import Darwin
import Foundation
import Network

/// An authenticated window WebSocket offers a one-use socket to its local web view.
/// The WebSocket retains ownership of the session and all reconnection decisions.
@MainActor
final class LocalTerminalBridge {
    typealias Publish = ([String: String], @escaping @MainActor (Bool) -> Void) -> Void
    private let publish: Publish
    private var streams: [String: Stream] = [:]
    private static let maxInput = 1 << 20
    private static let maxOutput = (16 << 20) + 128

    init(publish: @escaping Publish) {
        self.publish = publish
    }

    static func allows(_ document: URL?, endpoint: URL) -> Bool {
        guard let document, endpoint.host == "127.0.0.1",
              endpoint.scheme == "http" || endpoint.scheme == "https",
              endpoint.user == nil, endpoint.password == nil,
              document.user == nil, document.password == nil,
              ["", "/", "/index.html"].contains(document.path) else { return false }
        return PanelEndpointResolver.isAllowedPrimaryDocument(document, as: endpoint)
    }

    static func privateSocket(_ path: String) -> Bool {
        guard path.utf8.count < 104,
              path.range(of: #"\A/tmp/anymux-ipc-[0-9a-f]{32}/stream\.sock\z"#, options: .regularExpression) != nil
        else { return false }
        var dir = stat(), file = stat()
        return lstat((path as NSString).deletingLastPathComponent, &dir) == 0
            && dir.st_uid == getuid() && dir.st_mode & S_IFMT == S_IFDIR && dir.st_mode & 0o7777 == 0o700
            && lstat(path, &file) == 0 && file.st_uid == getuid()
            && file.st_mode & S_IFMT == S_IFSOCK && file.st_mode & 0o7777 == 0o600
    }

    func receive(_ message: [String: Any]) {
        guard let id = message["id"] as? String, (5...128).contains(id.utf8.count),
              id.hasPrefix("ipc-"), id.utf8.allSatisfy({
                  (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 45
              }) else { return }
        switch message["action"] as? String {
        case "open":
            guard streams[id] == nil, streams.count < 16,
                  let token = message["token"] as? String, token.utf8.count == 32,
                  token.range(of: #"\A[0-9a-f]{32}\z"#, options: .regularExpression) != nil,
                  let path = message["path"] as? String, Self.privateSocket(path) else {
                close(id)
                return
            }
            let stream = Stream(id: id, path: path, bridge: self)
            streams[id] = stream
            stream.start(token: token)
        case "send":
            guard let stream = streams[id] else { return }
            guard let text = message["data"] as? String, (1...Self.maxInput).contains(text.utf8.count) else {
                close(id)
                return
            }
            var size = UInt32(text.utf8.count).bigEndian
            var frame = withUnsafeBytes(of: &size) { Data($0) }
            frame.append(contentsOf: text.utf8)
            stream.send(frame)
        case "close":
            streams.removeValue(forKey: id)?.connection.cancel()
        default:
            break
        }
    }

    func reset() {
        for stream in streams.values { stream.connection.cancel() }
        streams.removeAll()
    }

    private func close(_ id: String) {
        streams.removeValue(forKey: id)?.connection.cancel()
        publish(["id": id, "type": "close"]) { _ in }
    }

    @MainActor
    private final class Stream {
        let id: String
        let connection: NWConnection
        weak var bridge: LocalTerminalBridge?
        private var pendingBytes = 0
        private var pendingFrames = 0

        init(id: String, path: String, bridge: LocalTerminalBridge) {
            self.id = id
            self.bridge = bridge
            connection = NWConnection(to: .unix(path: path), using: .tcp)
        }

        func start(token: String) {
            connection.stateUpdateHandler = { [weak self] state in
                switch state {
                case .failed, .waiting, .cancelled:
                    MainActor.assumeIsolated { self?.finish() }
                default:
                    break
                }
            }
            connection.start(queue: .main)
            send(Data(token.utf8))
            read()
        }

        private func finish() {
            guard let bridge, bridge.streams[id] === self else { return }
            bridge.close(id)
        }

        func send(_ data: Data) {
            let count = data.count
            guard pendingFrames < 1024, pendingBytes + count <= 4 << 20 else { return finish() }
            pendingBytes += count
            pendingFrames += 1
            connection.send(content: data, completion: .contentProcessed { [weak self] error in
                MainActor.assumeIsolated {
                    guard let self else { return }
                    self.pendingBytes -= count
                    self.pendingFrames -= 1
                    if error != nil { self.finish() }
                }
            })
        }

        /// Read one header and one body, then wait for WebKit before requesting more.
        private func read(bodySize: Int? = nil) {
            let count = bodySize ?? 4
            connection.receive(minimumIncompleteLength: count, maximumLength: count) { [weak self] data, _, _, error in
                MainActor.assumeIsolated {
                    guard error == nil, let data, data.count == count else { self?.finish(); return }
                    self?.received(data, header: bodySize == nil)
                }
            }
        }

        private func received(_ data: Data, header: Bool) {
            guard let bridge, bridge.streams[id] === self else { return }
            if header {
                let length = data.reduce(0) { ($0 << 8) | Int($1) }
                guard (1...LocalTerminalBridge.maxOutput).contains(length) else { return finish() }
                return read(bodySize: length)
            }
            let payload: String
            switch data.first {
            case 1:
                guard let text = String(data: data.dropFirst(), encoding: .utf8) else { return finish() }
                // SeamWindowSession ignores input-ack. Consume only the exact window-gateway
                // envelope here so the following echo needn't wait on a WebKit round trip.
                if data.count <= 128, text.hasPrefix(#"{"type":"input-ack","#),
                   text.range(of: #"\A\{"type":"input-ack","paneId":"%[0-9]+","seq":(?:0|[1-9][0-9]*),"duplicate":(?:true|false)\}\z"#,
                              options: .regularExpression) != nil {
                    return read()
                }
                payload = text
            case 2:
                payload = data.dropFirst().base64EncodedString()
            default:
                return finish()
            }
            bridge.publish(["id": id, "type": data.first == 1 ? "text" : "binary", "data": payload]) {
                [weak self] ok in
                guard let self, self.bridge?.streams[self.id] === self else { return }
                if ok { self.read() } else { self.finish() }
            }
        }
    }
}
