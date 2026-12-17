import Foundation
import Security

private final class NativeTerminalSocketDelegate: NSObject, URLSessionWebSocketDelegate, Sendable {
    let host: String
    let pinnedDER: Data?
    let didOpen: @Sendable (URLSessionWebSocketTask) -> Void

    init(host: String, pinnedDER: Data?, didOpen: @escaping @Sendable (URLSessionWebSocketTask) -> Void) {
        self.host = host
        self.pinnedDER = pinnedDER
        self.didOpen = didOpen
    }

    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
        didOpen(webSocketTask)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping @Sendable (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        guard let pinnedDER,
              challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust else {
            completionHandler(.performDefaultHandling, nil)
            return
        }
        guard challenge.protectionSpace.host.caseInsensitiveCompare(host) == .orderedSame,
              let trust = challenge.protectionSpace.serverTrust,
              let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate],
              let leaf = chain.first, SecCertificateCopyData(leaf) as Data == pinnedDER else {
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }
        completionHandler(.useCredential, URLCredential(trust: trust))
    }
}

struct NativeTerminalOutgoingQueue {
    enum Item: Equatable {
        case message(String, coalesceKey: String?)
        case input(paneId: String, Data)
        case ack(paneId: String, fence: UInt64, bytes: Int)

        var byteCost: Int {
            switch self {
            case let .message(raw, _): raw.utf8.count
            case let .input(_, data): data.count
            case .ack: 64
            }
        }
    }

    let maxItems: Int
    let maxBytes: Int
    private(set) var items: [Item] = []
    private(set) var pendingBytes = 0
    private(set) var inFlightBytes = 0

    var totalBytes: Int { pendingBytes + inFlightBytes }

    init(maxItems: Int = 1024, maxBytes: Int = 4 * 1024 * 1024) {
        self.maxItems = maxItems
        self.maxBytes = maxBytes
    }

    mutating func enqueue(_ item: Item) -> Bool {
        switch item {
        case let .message(raw, coalesceKey: key?) where !key.isEmpty:
            if let existingIndex = items.lastIndex(where: {
                if case let .message(_, existingKey) = $0 { return existingKey == key }
                return false
            }) {
                let previousBytes = items[existingIndex].byteCost
                let nextBytes = raw.utf8.count
                let delta = nextBytes - previousBytes
                guard delta <= maxBytes - totalBytes else { return false }
                items.remove(at: existingIndex)
                items.append(item)
                pendingBytes += delta
                return true
            }
        case let .ack(paneId, fence, bytes):
            if let existingIndex = items.lastIndex(where: {
                if case let .ack(existingPane, existingFence, _) = $0 {
                    return existingPane == paneId && existingFence == fence
                }
                return false
            }), case let .ack(_, _, previousBytes) = items[existingIndex] {
                items[existingIndex] = .ack(paneId: paneId, fence: fence, bytes: previousBytes + bytes)
                return true
            }
        default:
            break
        }

        let cost = item.byteCost
        guard items.count < maxItems, cost <= maxBytes - totalBytes else { return false }
        items.append(item)
        pendingBytes += cost
        return true
    }

    mutating func dequeue() -> Item? {
        guard !items.isEmpty else { return nil }
        let item = items.removeFirst()
        let cost = item.byteCost
        pendingBytes -= cost
        inFlightBytes += cost
        return item
    }

    mutating func finishInFlight(_ item: Item) {
        inFlightBytes = max(0, inFlightBytes - item.byteCost)
    }

    mutating func clear() {
        items.removeAll()
        pendingBytes = 0
        inFlightBytes = 0
    }
}

private struct InputCommand: Encodable, Sendable {
    let type = "input"
    let paneId: String
    let encoding = "base64"
    let data: String
}

private struct ControlEnvelope: Decodable, Sendable {
    let type: String
    let visible: Bool?
    let paneId: String?
}

private struct LayoutEnvelope: Decodable, Sendable {
    struct Pane: Decodable, Sendable {
        let id: String
        let kind: String?
    }

    let type: String
    let paneId: String?
    let panes: [Pane]?
}

private enum TransportCommand: Sendable {
    case start
    case sendMessage(String, visibilityEpoch: UInt64?)
    case sendInput(paneId: String, Data)
    case acknowledge(paneId: String, fence: UInt64, bytes: Int)
    case stop
}

private struct TransportDelivery: Sendable {
    let event: NativeTerminalConnection.Event
    let paneId: String?
    let fence: UInt64?
    let allowedInputPanes: Set<String>
    let snapshotHistories: [String: (lines: Int, total: Int)]
    let latestOutputFence: [String: UInt64]
    let visibilityEpoch: UInt64
}

private actor NativeTerminalTransport {
    private struct Ack {
        let fence: UInt64
        var unacknowledged = 0
        var pending = 0
    }

    private let request: URLRequest
    private let target: NativeTerminalTarget
    private let pinnedDER: Data?
    private let generation: UInt64
    private let commandStream: AsyncStream<TransportCommand>
    private let onDeliver: @MainActor @Sendable ([TransportDelivery], UInt64) -> Void
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()

    private var session: URLSession?
    private var socket: URLSessionWebSocketTask?
    private var reader: Task<Void, Never>?
    private var writer: Task<Void, Never>?
    private var writerWakeup: AsyncStream<Void>.Continuation?
    private var sendQueue = NativeTerminalOutgoingQueue(
        maxItems: NativeTerminalConnection.maxQueuedItems,
        maxBytes: NativeTerminalConnection.maxQueuedBytes
    )
    private var opened = false
    private var wire: NativeTerminalWindowWire?
    private var ackTimer: Task<Void, Never>?
    private var acks: [String: Ack] = [:]
    private var nextFence: UInt64 = 0
    private var currentFences: [String: UInt64] = [:]
    private var trackedPaneIds: Set<String> = []
    private var pendingBatch: [TransportDelivery] = []
    private var pendingOutputBytes = 0
    private var coalesceTimer: Task<Void, Never>?
    private var visibilityEpoch: UInt64 = 0

    init(
        request: URLRequest,
        target: NativeTerminalTarget,
        pinnedDER: Data?,
        generation: UInt64,
        commandStream: AsyncStream<TransportCommand>,
        onDeliver: @escaping @MainActor @Sendable ([TransportDelivery], UInt64) -> Void
    ) {
        self.request = request
        self.target = target
        self.pinnedDER = pinnedDER
        self.generation = generation
        self.commandStream = commandStream
        self.onDeliver = onDeliver
    }

    func runCommandLoop() async {
        defer { stopInternal() }
        for await command in commandStream {
            switch command {
            case .start:
                startInternal()
            case let .sendMessage(data, newVisibilityEpoch):
                if let newVisibilityEpoch {
                    visibilityEpoch = newVisibilityEpoch
                }
                handleSend(data)
            case let .sendInput(paneId, data):
                handleSendInput(data, paneId: paneId)
            case let .acknowledge(paneId, fence, bytes):
                handleAcknowledge(paneId: paneId, fence: fence, bytes: bytes)
            case .stop:
                stopInternal()
                return
            }
        }
    }

    private func startInternal() {
        guard socket == nil, let host = request.url?.host else { return }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        configuration.httpCookieStorage = nil
        configuration.urlCredentialStorage = nil
        let delegate = NativeTerminalSocketDelegate(host: host, pinnedDER: pinnedDER) { [weak self] socket in
            Task { await self?.didOpen(socket) }
        }
        let session = URLSession(configuration: configuration, delegate: delegate, delegateQueue: nil)
        let socket = session.webSocketTask(with: request)
        socket.maximumMessageSize = NativeTerminalConnection.maxWireMessageSize
        self.session = session
        self.socket = socket
        wire = NativeTerminalWindowWire(target: target)
        sendQueue.clear()
        let (wakeupStream, wakeupContinuation) = AsyncStream.makeStream(of: Void.self, bufferingPolicy: .bufferingNewest(1))
        writerWakeup = wakeupContinuation
        socket.resume()

        reader = Task { [weak self] in
            await self?.runReader(socket: socket)
        }
        writer = Task { [weak self] in
            await self?.runWriter(socket: socket, wakeupStream: wakeupStream)
        }
    }

    private func stopInternal() {
        let closedSocket = socket
        socket = nil
        writerWakeup?.finish()
        writerWakeup = nil
        reader?.cancel()
        reader = nil
        writer?.cancel()
        writer = nil
        ackTimer?.cancel()
        ackTimer = nil
        coalesceTimer?.cancel()
        coalesceTimer = nil
        pendingBatch.removeAll()
        pendingOutputBytes = 0
        closedSocket?.cancel(with: .goingAway, reason: nil)
        session?.invalidateAndCancel()
        session = nil
        wire = nil
        opened = false
        sendQueue.clear()
        acks.removeAll()
        currentFences.removeAll()
        trackedPaneIds.removeAll()
    }

    private func runReader(socket: URLSessionWebSocketTask) async {
        do {
            while !Task.isCancelled {
                let message = try await socket.receive()
                guard self.socket === socket else { return }
                didOpen(socket)
                guard self.socket === socket else { return }
                try receive(message)
            }
        } catch {
            finish(socket, error: error)
        }
    }

    private func runWriter(socket: URLSessionWebSocketTask, wakeupStream: AsyncStream<Void>) async {
        do {
            for await _ in wakeupStream {
                while self.socket === socket, let item = sendQueue.dequeue() {
                    try await write(item, to: socket)
                    if self.socket === socket { sendQueue.finishInFlight(item) }
                }
            }
        } catch {
            finish(socket, error: error)
        }
    }

    private func handleSend(_ data: String) {
        let envelope = try? decoder.decode(ControlEnvelope.self, from: Data(data.utf8))
        if let envelope, envelope.type == "visibility", let visible = envelope.visible {
            wire?.setVisibility(visible)
            if !visible {
                acks.removeAll()
                currentFences.removeAll()
            }
        }
        let key = envelope.flatMap(NativeTerminalConnection.coalesceKey(for:))
        _ = enqueue(.message(data, coalesceKey: key))
    }

    private func handleSendInput(_ data: Data, paneId: String) {
        guard !data.isEmpty, data.count <= NativeTerminalConnection.maxInputBytes,
              wire?.allowsInput(paneId: paneId) == true else {
            return
        }
        _ = enqueue(.input(paneId: paneId, data))
    }

    private func handleAcknowledge(paneId: String, fence: UInt64, bytes: Int) {
        guard bytes > 0, wire?.isHydrated(paneId: paneId) == true,
              var ack = acks[paneId], ack.fence == fence, bytes <= ack.unacknowledged else { return }
        ack.unacknowledged -= bytes
        ack.pending += bytes
        acks[paneId] = ack
        if ack.pending >= NativeTerminalConnection.ackBatchBytes {
            flushAcks()
        } else if ackTimer == nil {
            ackTimer = Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(4))
                if !Task.isCancelled { await self?.flushAcks() }
            }
        }
    }

    private func didOpen(_ socket: URLSessionWebSocketTask) {
        guard self.socket === socket, !opened else { return }
        opened = true
        enqueueImmediateDelivery(.open)
    }

    private func receive(_ message: URLSessionWebSocketTask.Message) throws {
        switch message {
        case let .string(raw):
            try wire?.consume(control: raw)
            updateTrackedPanes(fromControl: raw)
            acks = acks.filter { wire?.isHydrated(paneId: $0.key) == true }
            currentFences = currentFences.filter { wire?.isHydrated(paneId: $0.key) == true }
            enqueueImmediateDelivery(.message(raw))
        case let .data(raw):
            guard let frame = try wire?.consume(frame: raw) else { return }
            trackedPaneIds.insert(frame.paneId)
            switch frame.event {
            case .snapshot:
                nextFence &+= 1
                let fence = nextFence
                currentFences[frame.paneId] = fence
                if wire?.ackEnabled == true {
                    acks[frame.paneId] = Ack(fence: fence)
                }
                enqueueImmediateDelivery(.frame(paneId: frame.paneId, frame.event), paneId: frame.paneId, fence: fence)
            case let .output(bytes):
                let fence = currentFences[frame.paneId] ?? 0
                if wire?.ackEnabled == true {
                    acks[frame.paneId]?.unacknowledged += bytes.count
                }
                enqueueCoalescedOutput(paneId: frame.paneId, fence: fence, bytes: bytes)
            }
        @unknown default:
            throw NativeTerminalWire.Error.malformedFrame
        }
    }

    private func updateTrackedPanes(fromControl raw: String) {
        guard let envelope = try? decoder.decode(LayoutEnvelope.self, from: Data(raw.utf8)) else { return }
        switch envelope.type {
        case "layout":
            if let panes = envelope.panes {
                trackedPaneIds = Set(panes.compactMap { pane in
                    (pane.kind == nil || pane.kind == "terminal") ? pane.id : nil
                })
            }
        case "pane-exit":
            if let paneId = envelope.paneId {
                trackedPaneIds.remove(paneId)
            }
        case "exit", "window-exit":
            trackedPaneIds.removeAll()
        default:
            break
        }
    }

    private func currentStateMirrors() -> (
        allowedInputPanes: Set<String>,
        snapshotHistories: [String: (lines: Int, total: Int)],
        latestOutputFence: [String: UInt64]
    ) {
        guard let wire else { return ([], [:], currentFences) }
        var allowed: Set<String> = []
        var histories: [String: (lines: Int, total: Int)] = [:]
        for paneId in trackedPaneIds {
            if wire.allowsInput(paneId: paneId) {
                allowed.insert(paneId)
            }
            if let history = wire.snapshotHistory(paneId: paneId) {
                histories[paneId] = history
            }
        }
        return (allowed, histories, currentFences)
    }

    private func enqueueImmediateDelivery(
        _ event: NativeTerminalConnection.Event,
        paneId: String? = nil,
        fence: UInt64? = nil
    ) {
        let state = currentStateMirrors()
        pendingBatch.append(TransportDelivery(
            event: event,
            paneId: paneId,
            fence: fence,
            allowedInputPanes: state.allowedInputPanes,
            snapshotHistories: state.snapshotHistories,
            latestOutputFence: state.latestOutputFence,
            visibilityEpoch: visibilityEpoch
        ))
        flushPendingDeliveries()
    }

    private func enqueueCoalescedOutput(paneId: String, fence: UInt64, bytes: Data) {
        let state = currentStateMirrors()
        if let lastIndex = pendingBatch.indices.last,
           pendingBatch[lastIndex].paneId == paneId,
           pendingBatch[lastIndex].fence == fence,
           case let .frame(lastPaneId, .output(existing)) = pendingBatch[lastIndex].event,
           lastPaneId == paneId {
            var combined = existing
            combined.append(bytes)
            pendingBatch[lastIndex] = TransportDelivery(
                event: .frame(paneId: paneId, .output(combined)),
                paneId: paneId,
                fence: fence,
                allowedInputPanes: state.allowedInputPanes,
                snapshotHistories: state.snapshotHistories,
                latestOutputFence: state.latestOutputFence,
                visibilityEpoch: visibilityEpoch
            )
        } else {
            pendingBatch.append(TransportDelivery(
                event: .frame(paneId: paneId, .output(bytes)),
                paneId: paneId,
                fence: fence,
                allowedInputPanes: state.allowedInputPanes,
                snapshotHistories: state.snapshotHistories,
                latestOutputFence: state.latestOutputFence,
                visibilityEpoch: visibilityEpoch
            ))
        }
        pendingOutputBytes += bytes.count
        if pendingOutputBytes >= NativeTerminalConnection.outputCoalesceMaxBytes {
            flushPendingDeliveries()
        } else if coalesceTimer == nil {
            coalesceTimer = Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(4))
                if !Task.isCancelled { await self?.flushPendingDeliveries() }
            }
        }
    }

    private func flushPendingDeliveries() {
        coalesceTimer?.cancel()
        coalesceTimer = nil
        pendingOutputBytes = 0
        guard !pendingBatch.isEmpty else { return }
        let batch = pendingBatch
        pendingBatch.removeAll(keepingCapacity: true)
        let gen = generation
        let deliver = onDeliver
        Task { @MainActor in
            deliver(batch, gen)
        }
    }

    private func flushAcks() {
        ackTimer?.cancel()
        ackTimer = nil
        for (paneId, ack) in acks where ack.pending > 0 {
            acks[paneId]?.pending = 0
            guard enqueue(.ack(paneId: paneId, fence: ack.fence, bytes: ack.pending)) else { return }
        }
    }

    private func enqueue(_ item: NativeTerminalOutgoingQueue.Item) -> Bool {
        guard let socket, let writerWakeup else { return false }
        guard sendQueue.enqueue(item) else {
            finish(socket, message: "终端发送队列已满", code: 1013)
            return false
        }
        writerWakeup.yield(())
        return true
    }

    private func write(_ item: NativeTerminalOutgoingQueue.Item, to socket: URLSessionWebSocketTask) async throws {
        switch item {
        case let .message(raw, _):
            try await socket.send(.string(raw))
        case let .input(paneId, data):
            for start in stride(from: data.startIndex, to: data.endIndex, by: NativeTerminalConnection.inputChunkBytes) {
                guard self.socket === socket, wire?.allowsInput(paneId: paneId) == true else { return }
                let end = min(start + NativeTerminalConnection.inputChunkBytes, data.endIndex)
                let command = InputCommand(paneId: paneId, data: data[start..<end].base64EncodedString())
                let raw = String(decoding: try encoder.encode(command), as: UTF8.self)
                try await socket.send(.string(raw))
            }
        case let .ack(paneId, fence, bytes):
            guard acks[paneId]?.fence == fence, wire?.isHydrated(paneId: paneId) == true else { return }
            try await socket.send(.string("{\"type\":\"ack\",\"paneId\":\"\(paneId)\",\"bytes\":\(bytes)}"))
        }
    }

    private func finish(_ socket: URLSessionWebSocketTask, error: Swift.Error) {
        guard self.socket === socket else { return }
        if socket.closeCode != .invalid {
            let reason = socket.closeReason.map { String(decoding: $0, as: UTF8.self) } ?? ""
            finish(socket, code: socket.closeCode.rawValue, reason: reason)
        } else if error is NativeTerminalWire.Error || error is DecodingError {
            finish(socket, message: "终端窗口流协议无效", code: 1002)
        } else {
            let code = (error as NSError).code
            finish(socket, message: "终端连接已断开（\(code)）", code: 1006)
        }
    }

    private func finish(_ socket: URLSessionWebSocketTask, message: String? = nil, code: Int, reason: String = "") {
        guard self.socket === socket else { return }
        let existingBatch = pendingBatch
        pendingBatch.removeAll()
        stopInternal()
        var finalBatch = existingBatch
        let emptyAllowed: Set<String> = []
        let emptyHistories: [String: (lines: Int, total: Int)] = [:]
        let emptyFences: [String: UInt64] = [:]
        if let message {
            finalBatch.append(TransportDelivery(
                event: .error(message),
                paneId: nil,
                fence: nil,
                allowedInputPanes: emptyAllowed,
                snapshotHistories: emptyHistories,
                latestOutputFence: emptyFences,
                visibilityEpoch: visibilityEpoch
            ))
        }
        let resolvedReason = reason.isEmpty ? (message ?? "") : reason
        finalBatch.append(TransportDelivery(
            event: .close(code: code, reason: resolvedReason),
            paneId: nil,
            fence: nil,
            allowedInputPanes: emptyAllowed,
            snapshotHistories: emptyHistories,
            latestOutputFence: emptyFences,
            visibilityEpoch: visibilityEpoch
        ))
        let gen = generation
        let deliver = onDeliver
        Task { @MainActor in
            deliver(finalBatch, gen)
        }
    }
}

@MainActor
final class NativeTerminalConnection {
    enum Event: Sendable {
        case open
        case message(String)
        case frame(paneId: String, NativeTerminalWire.Event)
        case close(code: Int, reason: String)
        case error(String)
    }

    nonisolated static let maxWireMessageSize = NativeTerminalWire.maxSnapshotBytes + 25
    nonisolated static let maxQueuedItems = 1024
    nonisolated static let maxQueuedBytes = 4 * 1024 * 1024
    nonisolated static let maxCommandBytes = 512 * 1024
    nonisolated static let maxInputBytes = 1024 * 1024
    nonisolated static let inputChunkBytes = 64 * 1024
    nonisolated static let ackBatchBytes = 64 * 1024
    nonisolated static let outputCoalesceMaxBytes = 64 * 1024

    private let request: URLRequest
    private let pinnedDER: Data?
    private let onEvent: (Event) -> Void
    private var transport: NativeTerminalTransport?
    private var commandContinuation: AsyncStream<TransportCommand>.Continuation?
    private var generation: UInt64 = 0
    private var visibilityEpoch: UInt64 = 0
    private var localVisible = true
    private var allowedInputPanes: Set<String> = []
    private var snapshotHistories: [String: (lines: Int, total: Int)] = [:]
    private var latestOutputFence: [String: UInt64] = [:]

    init(request: URLRequest, pinnedDER: Data?, onEvent: @escaping (Event) -> Void) {
        self.request = request
        self.pinnedDER = pinnedDER
        self.onEvent = onEvent
    }

    func start() {
        guard transport == nil else { return }
        guard let target = NativeTerminalTarget(request: request), let url = request.url, url.host != nil,
              pinnedDER == nil || url.scheme == "wss" else {
            onEvent(.error("终端窗口流地址无效"))
            onEvent(.close(code: 1008, reason: "invalid window stream address"))
            return
        }
        generation &+= 1
        visibilityEpoch = 0
        localVisible = true
        let currentGeneration = generation
        let (commandStream, continuation) = AsyncStream.makeStream(of: TransportCommand.self)
        continuation.yield(.start)
        commandContinuation = continuation
        let transport = NativeTerminalTransport(
            request: request,
            target: target,
            pinnedDER: pinnedDER,
            generation: currentGeneration,
            commandStream: commandStream
        ) { [weak self] batch, gen in
            self?.deliverBatch(batch, generation: gen)
        }
        self.transport = transport
        Task {
            await transport.runCommandLoop()
        }
    }

    func stop() {
        generation &+= 1
        visibilityEpoch = 0
        localVisible = true
        allowedInputPanes.removeAll()
        snapshotHistories.removeAll()
        latestOutputFence.removeAll()
        commandContinuation?.yield(.stop)
        commandContinuation?.finish()
        commandContinuation = nil
        transport = nil
    }

    nonisolated static func coalesceKey(forControlJSON raw: String) -> String? {
        guard let envelope = try? JSONDecoder().decode(ControlEnvelope.self, from: Data(raw.utf8)) else {
            return nil
        }
        return coalesceKey(for: envelope)
    }

    fileprivate nonisolated static func coalesceKey(for envelope: ControlEnvelope) -> String? {
        switch envelope.type {
        case "resize-window", "resize":
            return "resize-window"
        case "resize-pane-batch":
            return "resize-pane-batch"
        case "resize-pane-size":
            if let paneId = envelope.paneId, !paneId.isEmpty {
                return "resize-pane-size:\(paneId)"
            }
            return nil
        default:
            return nil
        }
    }

    func send(_ data: String) {
        guard data.utf8.count <= Self.maxCommandBytes else {
            if transport != nil {
                stop()
                onEvent(.error("终端指令超过发送上限"))
                onEvent(.close(code: 1009, reason: "终端指令超过发送上限"))
            }
            return
        }
        var nextEpoch: UInt64?
        if data.contains("visibility"),
           let envelope = try? JSONDecoder().decode(ControlEnvelope.self, from: Data(data.utf8)),
           envelope.type == "visibility", let visible = envelope.visible {
            visibilityEpoch &+= 1
            nextEpoch = visibilityEpoch
            localVisible = visible
            if !visible {
                allowedInputPanes.removeAll()
                latestOutputFence.removeAll()
                snapshotHistories = snapshotHistories.mapValues { _ in (lines: 0, total: 0) }
            }
        }
        commandContinuation?.yield(.sendMessage(data, visibilityEpoch: nextEpoch))
    }

    @discardableResult
    func sendInput(_ data: Data, paneId: String) -> Bool {
        guard transport != nil, !data.isEmpty, data.count <= Self.maxInputBytes,
              allowedInputPanes.contains(paneId), let commandContinuation else {
            return false
        }
        commandContinuation.yield(.sendInput(paneId: paneId, data))
        return true
    }

    func snapshotHistory(paneId: String) -> (lines: Int, total: Int)? {
        snapshotHistories[paneId]
    }

    /// The canvas calls this after consuming live VT bytes. A snapshot replaces the
    /// pane's flow window and invalidates queued acknowledgements from its old fence.
    func acknowledge(paneId: String, bytes: Int) {
        guard bytes > 0, let fence = latestOutputFence[paneId], let commandContinuation else { return }
        commandContinuation.yield(.acknowledge(paneId: paneId, fence: fence, bytes: bytes))
    }

    private func deliverBatch(_ batch: [TransportDelivery], generation: UInt64) {
        guard self.generation == generation else { return }
        for delivery in batch {
            guard self.generation == generation else { return }
            let isStaleVisibility = delivery.visibilityEpoch < self.visibilityEpoch && !self.localVisible
            if isStaleVisibility {
                if case .frame = delivery.event { continue }
            } else {
                allowedInputPanes = delivery.allowedInputPanes
                snapshotHistories = delivery.snapshotHistories
                latestOutputFence = delivery.latestOutputFence
            }
            if case .close = delivery.event {
                allowedInputPanes.removeAll()
                snapshotHistories.removeAll()
                latestOutputFence.removeAll()
                commandContinuation?.finish()
                commandContinuation = nil
                transport = nil
            }
            onEvent(delivery.event)
        }
    }
}
