import Foundation

struct NativeTerminalTarget: Equatable, Sendable {
    let request: URLRequest
    let instanceId: String
    let sessionId: String
    let windowId: String
    let ackEnabled: Bool

    init?(request: URLRequest) {
        guard let url = request.url, let address = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let host = address.host?.lowercased(), !host.isEmpty,
              address.scheme == "wss" || (address.scheme == "ws" && Self.loopbackHosts.contains(host)),
              (1...65535).contains(address.port ?? 443),
              address.user == nil, address.password == nil, address.fragment == nil,
              request.httpMethod == "GET", request.httpBody == nil, request.httpBodyStream == nil,
              Self.matches(address.path, "(?:/n/[a-z0-9][a-z0-9._-]{0,63})?/ws/window-stream/@[0-9]+"),
              let query = address.queryItems else { return nil }

        func parameter(_ name: String) -> String? {
            let matches = query.filter { $0.name == name }
            return matches.count == 1 ? matches[0].value : nil
        }
        guard parameter("protocol") == "1", let instanceId = parameter("instanceId"),
              let sessionId = parameter("sessionId"), Self.matches(instanceId, "[0-9]+:[0-9]+"),
              Self.matches(sessionId, "[$][0-9]+"), let windowId = address.path.split(separator: "/").last else { return nil }

        self.request = request
        self.instanceId = instanceId
        self.sessionId = sessionId
        self.windowId = String(windowId)
        self.ackEnabled = parameter("ack") == "1"
    }

    init?(_ value: String?) {
        guard let value, var address = URLComponents(string: value),
              address.scheme == "ws", address.host == "127.0.0.1",
              let port = address.port, (1...65535).contains(port),
              address.user == nil, address.password == nil, address.fragment == nil,
              let query = address.queryItems, query.count == 2,
              let instanceId = query.first(where: { $0.name == "instanceId" })?.value,
              let sessionId = query.first(where: { $0.name == "sessionId" })?.value,
              Self.matches(instanceId, "[0-9]+:[0-9]+"), Self.matches(sessionId, "[$][0-9]+"),
              address.path.hasPrefix("/ws/window-stream/") else { return nil }

        let windowId = String(address.path.dropFirst("/ws/window-stream/".count))
        guard Self.matches(windowId, "@[0-9]+") else { return nil }
        address.queryItems = query + [
            URLQueryItem(name: "protocol", value: "1"),
            URLQueryItem(name: "device", value: "desktop"),
            URLQueryItem(name: "ack", value: "1"),
            URLQueryItem(name: "clientId", value: "native-" + UUID().uuidString)
        ]
        guard let url = address.url else { return nil }
        var request = URLRequest(url: url)
        request.setValue("http://127.0.0.1:\(port)", forHTTPHeaderField: "Origin")
        self.init(request: request)
    }

    private static let loopbackHosts: Set<String> = ["127.0.0.1", "localhost", "::1", "[::1]"]

    private static func matches(_ value: String, _ pattern: String) -> Bool {
        value.range(of: "\\A\(pattern)\\z", options: .regularExpression) != nil
    }
}

struct NativeTerminalGrid: Equatable, Sendable {
    let cols: Int
    let rows: Int

    var isValid: Bool { (1...2000).contains(cols) && (1...2000).contains(rows) }
}

/// Protocol 1 from lib/terminal/window-protocol.js. Snapshots fence live output
/// and can arrive in multiple WebSocket messages, including splits within UTF-8.
struct NativeTerminalWire: Sendable {
    enum Event: Equatable, Sendable {
        case snapshot(NativeTerminalGrid, Data)
        case output(Data)
    }

    enum Error: Swift.Error, Sendable {
        case malformedFrame
        case invalidIdentity
        case invalidLayout
    }

    private struct Assembly: Sendable {
        let sequence: UInt32
        let grid: NativeTerminalGrid
        let count: UInt32
        let historyLines: UInt32
        let historyTotal: UInt32
        var nextIndex: UInt32 = 0
        var bytes = Data()
    }

    static let maxSnapshotBytes = 24 * 1024 * 1024
    private let pane: UInt32
    private var lastSequence: UInt32?
    private var assembly: Assembly?
    private(set) var history = (lines: 0, total: 0)

    var hydrated: Bool { lastSequence != nil && assembly == nil }
    var bufferedSnapshotBytes: Int { assembly?.bytes.count ?? 0 }

    init(pane: UInt32) { self.pane = pane }

    mutating func consume(_ frame: Data) throws -> Event? {
        let number = try Self.paneNumber(in: frame)
        guard let kind = frame.first else { throw Error.malformedFrame }
        guard number == pane else { return nil }
        let sequence = frame.bigEndian(at: 5, width: 4)

        if kind == 1 {
            guard assembly == nil else { throw Error.malformedFrame }
            guard let lastSequence, Int32(bitPattern: sequence &- lastSequence) > 0 else { return nil }
            self.lastSequence = sequence
            return .output(frame.dropFirst(9))
        }

        guard (kind == 2 || kind == 3), frame.count >= (kind == 2 ? 21 : 25) else {
            throw Error.malformedFrame
        }
        let grid = NativeTerminalGrid(cols: Int(frame.bigEndian(at: 9, width: 2)),
                                      rows: Int(frame.bigEndian(at: 11, width: 2)))
        guard grid.isValid else { throw Error.malformedFrame }
        if kind == 2 {
            guard assembly == nil, frame.count - 21 <= Self.maxSnapshotBytes else { throw Error.malformedFrame }
            lastSequence = sequence
            history = (Int(frame.bigEndian(at: 13, width: 4)), Int(frame.bigEndian(at: 17, width: 4)))
            return .snapshot(grid, frame.dropFirst(21))
        }

        let index = frame.bigEndian(at: 21, width: 2)
        let count = frame.bigEndian(at: 23, width: 2)
        let historyLines = frame.bigEndian(at: 13, width: 4)
        let historyTotal = frame.bigEndian(at: 17, width: 4)
        if index == 0 {
            guard assembly == nil else { throw Error.malformedFrame }
            assembly = Assembly(sequence: sequence, grid: grid, count: count,
                                historyLines: historyLines, historyTotal: historyTotal)
        }
        guard var pending = assembly, count > 0, index < count, index == pending.nextIndex,
              count == pending.count, sequence == pending.sequence, grid == pending.grid,
              historyLines == pending.historyLines, historyTotal == pending.historyTotal,
              frame.count - 25 <= Self.maxSnapshotBytes - pending.bytes.count else {
            throw Error.malformedFrame
        }
        assembly = nil
        pending.bytes.append(frame.dropFirst(25))
        pending.nextIndex += 1
        if pending.nextIndex == count {
            lastSequence = sequence
            history = (Int(pending.historyLines), Int(pending.historyTotal))
            return .snapshot(grid, pending.bytes)
        }
        assembly = pending
        return nil
    }

    static func paneNumber(in frame: Data) throws -> UInt32 {
        guard frame.count >= 9 else { throw Error.malformedFrame }
        switch frame.first {
        case 1:
            break
        case 2 where frame.count >= 21, 3 where frame.count >= 25:
            break
        default:
            throw Error.malformedFrame
        }
        return frame.bigEndian(at: 1, width: 4)
    }

    static func paneNumber(for id: String) -> UInt32? {
        guard id.first == "%", let number = UInt32(id.dropFirst()), id == "%\(number)" else { return nil }
        return number
    }
}

/// Layout determines pane membership. Each terminal pane has its own snapshot
/// fence and sequence because frames from different panes can interleave.
struct NativeTerminalWindowWire: Sendable {
    private struct Control: Decodable, Sendable {
        struct Pane: Decodable, Sendable {
            let id: String
            let kind: String?
        }

        struct PaneLease: Decodable, Sendable {
            let inputAllowed: Bool
        }

        let type: String
        let instanceId: String?
        let sessionId: String?
        let windowId: String?
        let paneId: String?
        let panes: [Pane]?
        let protocolVersion: Int?
        let inputAllowed: Bool?
        let paneLeases: [String: PaneLease]?
        let sizeLease: String?

        enum CodingKeys: String, CodingKey {
            case type, instanceId, sessionId, windowId, paneId, panes, inputAllowed, paneLeases, sizeLease
            case protocolVersion = "protocol"
        }
    }

    private let target: NativeTerminalTarget
    private var ready = false
    private var visible = true
    private var inputAllowed = false
    private var paneLeases: [String: Control.PaneLease]?
    private var panes: [UInt32: NativeTerminalWire] = [:]

    init(target: NativeTerminalTarget) { self.target = target }

    var ackEnabled: Bool { target.ackEnabled }

    mutating func consume(control raw: String) throws {
        let message = try JSONDecoder().decode(Control.self, from: Data(raw.utf8))
        switch message.type {
        case "ready", "size-lease":
            if message.type == "ready" {
                guard message.protocolVersion == 1, message.instanceId == target.instanceId,
                      message.sessionId == target.sessionId, message.windowId == target.windowId else {
                    throw NativeTerminalWire.Error.invalidIdentity
                }
                ready = true
            } else {
                guard (message.protocolVersion ?? 1) == 1, (message.instanceId ?? target.instanceId) == target.instanceId,
                      (message.sessionId ?? target.sessionId) == target.sessionId,
                      (message.windowId ?? target.windowId) == target.windowId else {
                    throw NativeTerminalWire.Error.invalidIdentity
                }
            }
            inputAllowed = message.inputAllowed ?? (message.sizeLease.map { $0 != "observer" } ?? false)
            paneLeases = message.paneLeases
        case "layout":
            guard message.windowId == target.windowId else { throw NativeTerminalWire.Error.invalidIdentity }
            guard let layout = message.panes else { throw NativeTerminalWire.Error.invalidLayout }
            var seen = Set<UInt32>()
            var next: [UInt32: NativeTerminalWire] = [:]
            for pane in layout {
                guard let number = NativeTerminalWire.paneNumber(for: pane.id), seen.insert(number).inserted else {
                    throw NativeTerminalWire.Error.invalidLayout
                }
                if pane.kind == nil || pane.kind == "terminal" {
                    next[number] = panes[number] ?? NativeTerminalWire(pane: number)
                }
            }
            panes = next
        case "pane-exit":
            guard let id = message.paneId, let number = NativeTerminalWire.paneNumber(for: id) else {
                throw NativeTerminalWire.Error.invalidLayout
            }
            panes.removeValue(forKey: number)
        case "exit", "window-exit":
            guard (message.windowId ?? target.windowId) == target.windowId else {
                throw NativeTerminalWire.Error.invalidIdentity
            }
            ready = false
            panes.removeAll()
        default:
            break
        }
    }

    mutating func consume(frame: Data) throws -> (paneId: String, event: NativeTerminalWire.Event)? {
        let number = try NativeTerminalWire.paneNumber(in: frame)
        guard ready, visible else { return nil }
        let event = try panes[number]?.consume(frame)
        if frame.first == 3 {
            let bufferedBytes = panes.values.reduce(0) { $0 + $1.bufferedSnapshotBytes }
            guard bufferedBytes <= NativeTerminalWire.maxSnapshotBytes else { throw NativeTerminalWire.Error.malformedFrame }
        }
        return event.map { ("%\(number)", $0) }
    }

    func isHydrated(paneId: String) -> Bool {
        guard let number = NativeTerminalWire.paneNumber(for: paneId) else { return false }
        return ready && visible && panes[number]?.hydrated == true
    }

    func snapshotHistory(paneId: String) -> (lines: Int, total: Int)? {
        guard let number = NativeTerminalWire.paneNumber(for: paneId) else { return nil }
        return panes[number]?.history
    }

    func allowsInput(paneId: String) -> Bool {
        guard isHydrated(paneId: paneId) else { return false }
        return paneLeases.map { $0[paneId]?.inputAllowed == true } ?? inputAllowed
    }

    mutating func setVisibility(_ visible: Bool) {
        self.visible = visible
        if !visible {
            for number in panes.keys { panes[number] = NativeTerminalWire(pane: number) }
        }
    }
}

private extension Data {
    func bigEndian(at offset: Int, width: Int) -> UInt32 {
        dropFirst(offset).prefix(width).reduce(0) { ($0 << 8) | UInt32($1) }
    }
}
