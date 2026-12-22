import Darwin
import Foundation

@main
@MainActor
struct LocalTerminalBridgeTests {
    static func wait(_ condition: () -> Bool) async throws {
        for _ in 0..<500 {
            if condition() { return }
            try await Task.sleep(for: .milliseconds(4))
        }
        fatalError("Local terminal bridge timed out")
    }

    static func main() async throws {
        let local = URL(string: "http://127.0.0.1:7681/")!
        precondition(LocalTerminalBridge.allows(local, endpoint: local))
        precondition(LocalTerminalBridge.allows(URL(string: "http://127.0.0.1:7681/index.html#/workbench"), endpoint: local))
        for value in ["https://127.0.0.1:7681/", "http://127.0.0.1:7682/", "http://127.0.0.1:7681/n/remote/",
                      "http://localhost:7681/", "http://user@127.0.0.1:7681/", "https://remote.example/"] {
            let url = URL(string: value)!
            precondition(!LocalTerminalBridge.allows(url, endpoint: local))
            if url.host != local.host { precondition(!LocalTerminalBridge.allows(url, endpoint: url)) }
        }

        let token = UUID().uuidString.lowercased().replacingOccurrences(of: "-", with: "")
        let dir = "/tmp/anymux-ipc-" + token
        let path = dir + "/stream.sock"
        precondition(mkdir(dir, 0o700) == 0)
        defer { try? FileManager.default.removeItem(atPath: dir) }
        let listener = socket(AF_UNIX, SOCK_STREAM, 0)
        precondition(listener >= 0)
        defer { close(listener) }
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
        withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: path.utf8) }
        let status = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(listener, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
        }
        precondition(status == 0 && listen(listener, 1) == 0 && fcntl(listener, F_SETFL, O_NONBLOCK) == 0)
        precondition(chmod(path, 0o644) == 0 && !LocalTerminalBridge.privateSocket(path))
        precondition(chmod(path, 0o600) == 0)
        precondition(LocalTerminalBridge.privateSocket(path))
        precondition(!LocalTerminalBridge.privateSocket(dir + "/./stream.sock"))
        precondition(chmod(dir, 0o755) == 0 && !LocalTerminalBridge.privateSocket(path))
        precondition(chmod(dir, 0o700) == 0)
        let alias = "/tmp/anymux-ipc-" + String(token.reversed())
        precondition(symlink(dir, alias) == 0)
        defer { unlink(alias) }
        precondition(!LocalTerminalBridge.privateSocket(alias + "/stream.sock"))

        var events: [[String: String]] = []
        var resume: (@MainActor (Bool) -> Void)?
        let bridge = LocalTerminalBridge { event, done in
            events.append(event)
            if event["type"] == "text" { resume = done } else { done(true) }
        }
        defer { bridge.reset() }
        let id = "ipc-" + UUID().uuidString
        let request = ["action": "open", "id": id, "token": token, "path": path]
        bridge.receive(request.merging(["id": "ipc-wrong.id"]) { _, v in v })
        precondition(events.isEmpty)
        bridge.receive(request.merging(["token": token + "0"]) { _, v in v })
        precondition(events == [["id": id, "type": "close"]])
        events.removeAll()
        bridge.receive(request)
        let text = #"{"type":"input","data":"中文"}"#
        bridge.receive(["action": "send", "id": id, "data": text])
        bridge.receive(["action": "send", "id": id, "data": "{}"])
        var peer: Int32 = -1
        try await wait {
            peer = accept(listener, nil, nil)
            return peer >= 0 || !events.isEmpty
        }
        precondition(peer >= 0, "Unix socket connection failed")
        defer { close(peer) }
        let expected = Array(token.utf8) + [0, 0, 0, UInt8(text.utf8.count)] + Array(text.utf8) + [0, 0, 0, 2, 123, 125]
        var actual: [UInt8] = []
        try await wait {
            var bytes = [UInt8](repeating: 0, count: 256)
            let n = recv(peer, &bytes, 256, MSG_DONTWAIT)
            if n > 0 { actual.append(contentsOf: bytes.prefix(n)) }
            return actual.count >= expected.count
        }
        precondition(actual == expected)
        func sendBytes(_ bytes: [UInt8]) {
            precondition(send(peer, bytes, bytes.count, 0) == bytes.count)
        }
        func sendText(_ text: String) {
            sendBytes([0, 0, 0, UInt8(text.utf8.count + 1), 1] + Array(text.utf8))
        }
        sendBytes([0, 0])
        try await Task.sleep(for: .milliseconds(5))
        sendBytes([0, 3, 1, 123, 125])
        sendText(#"{"type":"input-ack","paneId":"%1","seq":23,"duplicate":false}"#)
        sendText(#"{"type":"input-ack","paneId":"%1","seq":23,"duplicate":true}"#)
        sendBytes([0, 0, 0, 4, 2, 0, 1, 255])
        try await wait { !events.isEmpty }
        try await Task.sleep(for: .milliseconds(10))
        precondition(events == [["id": id, "type": "text", "data": "{}"]])
        resume?(true)
        // A snapshot can exceed the kernel's socket buffer.
        let snapshot = Data(repeating: 0x42, count: 256 * 1024)
        sendBytes([0, 4, 0, 1, 2])
        var sent = 0
        try await wait {
            let n = snapshot.withUnsafeBytes { bytes in
                send(peer, bytes.baseAddress!.advanced(by: sent), bytes.count - sent, MSG_DONTWAIT)
            }
            if n > 0 { sent += n }
            return sent == snapshot.count
        }
        try await wait { events.count >= 3 }
        precondition(events[1] == ["id": id, "type": "binary", "data": "AAH/"])
        precondition(events[2] == ["id": id, "type": "binary", "data": snapshot.base64EncodedString()])
        let extended = #"{"type":"input-ack","paneId":"%1","seq":24,"duplicate":false,"extra":1}"#
        sendText(extended)
        try await wait { events.count == 4 }
        precondition(events.removeLast() == ["id": id, "type": "text", "data": extended])
        resume?(true)
        sendBytes([1, 0, 0, 129])
        try await wait { events.count >= 4 }
        precondition(events[3] == ["id": id, "type": "close"])
        bridge.receive(request)
        bridge.receive(["action": "send", "id": id, "data": String(repeating: "a", count: 1_048_577)])
        precondition(events.count == 5 && events[4]["type"] == "close")
        bridge.receive(request)
        bridge.reset()
        try await Task.sleep(for: .milliseconds(10))
        precondition(events.count == 5)
        precondition(rename(path, dir + "/original") == 0)
        precondition(symlink("original", path) == 0 && !LocalTerminalBridge.privateSocket(path))
        print("Local terminal origin, private Unix socket, framing and flow control checks passed")
    }
}
