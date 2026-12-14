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

@MainActor
final class NativeTerminalConnection {
    enum Event {
        case open
        case message(String)
        case frame(paneId: String, NativeTerminalWire.Event)
        case close(code: Int, reason: String)
        case error(String)
    }

    private struct Ack {
        let fence: UInt64
        var unacknowledged = 0
        var pending = 0
    }

    private struct InputCommand: Encodable {
        let type = "input"
        let paneId: String
        let encoding = "base64"
        let data: String
    }

    private struct ControlEnvelope: Decodable {
        let type: String
        let visible: Bool?
        let paneId: String?
    }

    nonisolated static let maxWireMessageSize = NativeTerminalWire.maxSnapshotBytes + 25
    nonisolated static let maxQueuedItems = 1024
    private static let maxQueuedBytes = 4 * 1024 * 1024
    private static let maxCommandBytes = 512 * 1024
    private static let maxInputBytes = 1024 * 1024
    private static let inputChunkBytes = 64 * 1024
    private static let ackBatchBytes = 64 * 1024

    private let request: URLRequest
    private let pinnedDER: Data?
    private let onEvent: (Event) -> Void
    private let encoder = JSONEncoder()
    private var session: URLSession?
    private var socket: URLSessionWebSocketTask?
    private var reader: Task<Void, Never>?
    private var writer: Task<Void, Never>?
    private var writerWakeup: AsyncStream<Void>.Continuation?
    private var sendQueue = NativeTerminalOutgoingQueue(maxItems: maxQueuedItems, maxBytes: maxQueuedBytes)
    private var opened = false
    private var wire: NativeTerminalWindowWire?
    private var ackTimer: Task<Void, Never>?
    private var acks: [String: Ack] = [:]
    private var nextFence: UInt64 = 0

    init(request: URLRequest, pinnedDER: Data?, onEvent: @escaping (Event) -> Void) {
        self.request = request
        self.pinnedDER = pinnedDER
        self.onEvent = onEvent
    }

    func start() {
        guard socket == nil else { return }
        guard let target = NativeTerminalTarget(request: request), let url = request.url, let host = url.host,
              pinnedDER == nil || url.scheme == "wss" else {
            onEvent(.error("终端窗口流地址无效"))
            onEvent(.close(code: 1008, reason: "invalid window stream address"))
            return
        }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        configuration.httpCookieStorage = nil
        configuration.urlCredentialStorage = nil
        let delegate = NativeTerminalSocketDelegate(host: host, pinnedDER: pinnedDER) { [weak self] socket in
            Task { @MainActor in self?.didOpen(socket) }
        }
        let session = URLSession(configuration: configuration, delegate: delegate, delegateQueue: nil)
        let socket = session.webSocketTask(with: request)
        socket.maximumMessageSize = Self.maxWireMessageSize
        self.session = session
        self.socket = socket
        wire = NativeTerminalWindowWire(target: target)
        sendQueue.clear()
        let (wakeupStream, wakeupContinuation) = AsyncStream.makeStream(of: Void.self, bufferingPolicy: .bufferingNewest(1))
        writerWakeup = wakeupContinuation
        socket.resume()

        reader = Task { [weak self] in
            do {
                while !Task.isCancelled {
                    let message = try await socket.receive()
                    guard let self, self.socket === socket else { return }
                    self.didOpen(socket)
                    guard self.socket === socket else { return }
                    try self.receive(message)
                }
            } catch {
                self?.finish(socket, error: error)
            }
        }
        writer = Task { [weak self] in
            do {
                for await _ in wakeupStream {
                    while let self, self.socket === socket, let item = self.sendQueue.dequeue() {
                        try await self.write(item, to: socket)
                        if self.socket === socket { self.sendQueue.finishInFlight(item) }
                    }
                }
            } catch {
                self?.finish(socket, error: error)
            }
        }
    }

    func stop() {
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
        closedSocket?.cancel(with: .goingAway, reason: nil)
        session?.invalidateAndCancel()
        session = nil
        wire = nil
        opened = false
        sendQueue.clear()
        acks.removeAll()
    }

    nonisolated static func coalesceKey(forControlJSON raw: String) -> String? {
        guard let envelope = try? JSONDecoder().decode(ControlEnvelope.self, from: Data(raw.utf8)) else {
            return nil
        }
        return coalesceKey(for: envelope)
    }

    private nonisolated static func coalesceKey(for envelope: ControlEnvelope) -> String? {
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
            if let socket { finish(socket, message: "终端指令超过发送上限", code: 1009) }
            return
        }
        let envelope = try? JSONDecoder().decode(ControlEnvelope.self, from: Data(data.utf8))
        if let envelope, envelope.type == "visibility", let visible = envelope.visible {
            wire?.setVisibility(visible)
            if !visible { acks.removeAll() }
        }
        let key = envelope.flatMap(Self.coalesceKey(for:))
        _ = enqueue(.message(data, coalesceKey: key))
    }

    @discardableResult
    func sendInput(_ data: Data, paneId: String) -> Bool {
        guard !data.isEmpty, data.count <= Self.maxInputBytes, wire?.allowsInput(paneId: paneId) == true else {
            return false
        }
        return enqueue(.input(paneId: paneId, data))
    }

    func snapshotHistory(paneId: String) -> (lines: Int, total: Int)? {
        wire?.snapshotHistory(paneId: paneId)
    }

    /// The canvas calls this after consuming live VT bytes. A snapshot replaces the
    /// pane's flow window and invalidates queued acknowledgements from its old fence.
    func acknowledge(paneId: String, bytes: Int) {
        guard bytes > 0, wire?.isHydrated(paneId: paneId) == true,
              var ack = acks[paneId], bytes <= ack.unacknowledged else { return }
        ack.unacknowledged -= bytes
        ack.pending += bytes
        acks[paneId] = ack
        if ack.pending >= Self.ackBatchBytes {
            flushAcks()
        } else if ackTimer == nil {
            ackTimer = Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(4))
                if !Task.isCancelled { self?.flushAcks() }
            }
        }
    }

    private func didOpen(_ socket: URLSessionWebSocketTask) {
        guard self.socket === socket, !opened else { return }
        opened = true
        onEvent(.open)
    }

    private func receive(_ message: URLSessionWebSocketTask.Message) throws {
        switch message {
        case let .string(raw):
            try wire?.consume(control: raw)
            acks = acks.filter { wire?.isHydrated(paneId: $0.key) == true }
            onEvent(.message(raw))
        case let .data(raw):
            guard let frame = try wire?.consume(frame: raw) else { return }
            if wire?.ackEnabled == true {
                switch frame.event {
                case .snapshot:
                    nextFence &+= 1
                    acks[frame.paneId] = Ack(fence: nextFence)
                case let .output(bytes):
                    acks[frame.paneId]?.unacknowledged += bytes.count
                }
            }
            onEvent(.frame(paneId: frame.paneId, frame.event))
        @unknown default:
            throw NativeTerminalWire.Error.malformedFrame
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
            for start in stride(from: data.startIndex, to: data.endIndex, by: Self.inputChunkBytes) {
                guard self.socket === socket, wire?.allowsInput(paneId: paneId) == true else { return }
                let end = min(start + Self.inputChunkBytes, data.endIndex)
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
        stop()
        if let message { onEvent(.error(message)) }
        onEvent(.close(code: code, reason: reason.isEmpty ? (message ?? "") : reason))
    }
}
