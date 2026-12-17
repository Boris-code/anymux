import CoreGraphics
import Foundation

@main
struct NativeTerminalBridgeTests {
    static func main() {
        let panel = URL(string: "http://127.0.0.1:7682/")!
        let local = "ws://127.0.0.1:7682/ws/window-stream/%400?protocol=1"
        let hub = "ws://127.0.0.1:7682/n/remote-1/ws/window-stream/@2?protocol=1&token=test"
        precondition(NativeTerminalBridgePolicy.request(local, endpoint: panel) != nil)
        precondition(NativeTerminalBridgePolicy.request(hub, endpoint: panel) != nil)
        precondition(NativeTerminalBridgePolicy.request(hub, endpoint: panel)?
            .value(forHTTPHeaderField: "Origin") == "http://127.0.0.1:7682")
        for invalid in [
            local.replacingOccurrences(of: "7682", with: "7681"),
            local.replacingOccurrences(of: "127.0.0.1", with: "example.test"),
            local.replacingOccurrences(of: "127.0.0.1", with: "user@127.0.0.1"),
            local.replacingOccurrences(of: "window-stream", with: "terminal"),
            local.replacingOccurrences(of: "protocol=1", with: "protocol=2"),
            hub.replacingOccurrences(of: "remote-1", with: "%2Fother"),
            hub + "#fragment"
        ] {
            precondition(NativeTerminalBridgePolicy.request(invalid, endpoint: panel) == nil)
        }
        let secure = URL(string: "https://panel.example.test")!
        precondition(NativeTerminalBridgePolicy.request("wss://panel.example.test/ws/window-stream/@9?protocol=1", endpoint: secure) != nil)
        precondition(NativeTerminalBridgePolicy.request("ws://panel.example.test/ws/window-stream/@9?protocol=1",
                                                       endpoint: URL(string: "http://panel.example.test")!) == nil)
        let cookie = HTTPCookie(properties: [.domain: "panel.example.test", .path: "/n/r1",
            .name: "session", .value: "bench", .secure: "TRUE"])!
        precondition(NativeTerminalBridgePolicy.cookies([cookie], for: URL(string: "wss://panel.example.test/n/r1/ws")!) == "session=bench")
        precondition(NativeTerminalBridgePolicy.cookies([cookie], for: URL(string: "wss://panel.example.test/n/r12/ws")!) != "session=bench")
        precondition(NativeTerminalBridgePolicy.cookies([cookie], for: URL(string: "ws://panel.example.test/n/r1/ws")!) != "session=bench")

        let pane = CGRect(x: 10, y: 10, width: 100, height: 100)
        let first = CGRect(x: 30, y: 30, width: 25, height: 30)
        let second = CGRect(x: 35, y: 40, width: 25, height: 30)
        let visible = NativeTerminalBridgePolicy.visibleAreas(in: pane, avoiding: [first, second])
        let area = visible.reduce(0) { $0 + $1.width * $1.height }
        precondition(area == 10_000 - 2 * 750 + 400)
        precondition(visible.contains { $0.contains(CGPoint(x: 12, y: 12)) })
        precondition(!visible.contains { $0.contains(CGPoint(x: 40, y: 45)) })
        precondition(NativeTerminalBridgePolicy.visibleAreas(in: pane, avoiding: [pane]).isEmpty)

        let scale = CGSize(width: 2, height: 2)
        let parsed = NativeTerminalBridgePolicy.parseTransition([
            "durationMs": 280,
            "stageClip": ["x": 10, "y": 20, "width": 500, "height": 400],
            "incoming": [[
                "paneId": "%2",
                "dx": 999,
                "dy": -40,
                "scale": 0.9,
                "opacity": 0.12,
                "pivotX": 250,
                "pivotY": 200
            ], [
                "paneId": "bad-id",
                "dx": 10,
                "dy": 10
            ]],
            "outgoing": [[
                "paneId": "%1",
                "dx": -92,
                "dy": 12,
                "scale": 0.2,
                "opacity": -1
            ]]
        ], scale: scale)
        precondition(parsed != nil)
        precondition(parsed?.duration == 0.28)
        precondition(parsed?.stageClip == CGRect(x: 20, y: 40, width: 1000, height: 800))
        precondition(parsed?.incoming.count == 1)
        precondition(parsed?.incoming.first?.paneId == "%2")
        precondition(parsed?.incoming.first?.dx == 800)
        precondition(parsed?.incoming.first?.dy == -80)
        precondition(parsed?.incoming.first?.scale == 0.9)
        precondition(parsed?.incoming.first?.pivotX == 500)
        precondition(parsed?.outgoing.first?.paneId == "%1")
        precondition(parsed?.outgoing.first?.dx == -184)
        precondition(parsed?.outgoing.first?.scale == 0.5)
        precondition(parsed?.outgoing.first?.opacity == 0)
        precondition(NativeTerminalBridgePolicy.parseTransition(["incoming": [], "outgoing": []], scale: scale) == nil)
        precondition(NativeTerminalBridgePolicy.parseTransition(nil, scale: scale) == nil)
        print("Native workbench origin and occlusion checks passed")
    }
}
