import AppKit
import Foundation

private struct TestFailure: Error, CustomStringConvertible {
    let description: String
}

private func expect(_ condition: @autoclosure () -> Bool, _ message: String) throws {
    if !condition() { throw TestFailure(description: message) }
}

@MainActor
private final class TitlebarProbeWindow: NSWindow {
    var simulatedFullScreen = false
    var zoomCallCount = 0
    var miniaturizeCallCount = 0
    var performDragCallCount = 0

    override var styleMask: NSWindow.StyleMask {
        get { simulatedFullScreen ? super.styleMask.union(.fullScreen) : super.styleMask }
        set { super.styleMask = newValue }
    }

    override func zoom(_ sender: Any?) {
        zoomCallCount += 1
    }

    override func miniaturize(_ sender: Any?) {
        miniaturizeCallCount += 1
    }

    override func performDrag(with event: NSEvent) {
        performDragCallCount += 1
    }
}

@main
struct Wave7AFixesTests {
    @MainActor
    static func main() async {
        do {
            try testNotificationPayloadAndUserInfo()
            try testTitlebarFullscreenAndDoubleClick()
            try testOutgoingQueueCoalescingAndFrameSize()
            try await testDesktopHelperWatchdogAndPolling()
            try testMacPermissionsActivationGuard()
            print("Wave 7A macOS shell fix checks passed: notifications, titlebar fullscreen/double-click, outgoing queue/frame size, desktop helper watchdog/polling, permissions activation guard")
        } catch {
            fputs("Wave 7A macOS shell fix test failed: \(error)\n", stderr)
            exit(1)
        }
    }

    private static func testNotificationPayloadAndUserInfo() throws {
        // Legacy payload still parses cleanly
        let legacy = NativeNotificationPayload(messageBody: [
            "id": "n-1",
            "session": "main",
            "windowIndex": "2",
            "windowName": "editor",
            "command": "npm test",
        ])
        try expect(legacy != nil, "legacy notification payload must parse")
        try expect(legacy?.session == "main" && legacy?.windowIndex == "2", "legacy fields mismatch")
        try expect(legacy?.serverId == nil && legacy?.paneId == nil, "legacy payload should leave modern IDs nil")

        // Rich modern payload with serverId/sessionId/windowId/paneId
        let modern = NativeNotificationPayload(messageBody: [
            "id": "n-2",
            "session": "work",
            "windowIndex": 3,
            "windowName": "claude",
            "command": "等待输入",
            "serverId": "gpu-1",
            "sessionId": "$4",
            "windowId": "@12",
            "paneId": "%42",
        ])
        try expect(modern != nil, "modern notification payload must parse")
        try expect(modern?.windowIndex == "3", "numeric windowIndex must normalize to String")
        try expect(modern?.serverId == "gpu-1", "serverId was dropped")
        try expect(modern?.sessionId == "$4", "sessionId was dropped")
        try expect(modern?.windowId == "@12", "windowId was dropped")
        try expect(modern?.paneId == "%42", "paneId was dropped")

        // userInfo round-trip preserves all modern fields
        let userInfo = modern!.userInfoDictionary()
        let restored = NativeNotificationPayload(id: "n-2", userInfo: userInfo)
        try expect(restored == modern, "userInfo round-trip lost modern notification target fields")

        // Modern-only payload (windowId/paneId without session/windowIndex)
        let modernOnly = NativeNotificationPayload(messageBody: [
            "id": "n-3",
            "serverId": "local",
            "windowId": "@9",
            "paneId": "%15",
        ])
        try expect(modernOnly != nil && modernOnly!.hasNavigationTarget, "modern-only target should parse")
        let js = modernOnly!.jsPayload()
        try expect(js["serverId"] as? String == "local" && js["windowId"] as? String == "@9" && js["paneId"] as? String == "%15", "jsPayload missing modern fields")

        // Empty payload without any target must be rejected
        let empty = NativeNotificationPayload(messageBody: ["id": "bad", "command": "noop"])
        try expect(empty == nil, "notification without navigation target must be rejected")
    }

    @MainActor
    private static func testTitlebarFullscreenAndDoubleClick() throws {
        _ = NSApplication.shared
        let window = TitlebarProbeWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1000, height: 700),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        let container = NSView(frame: NSRect(x: 0, y: 0, width: 1000, height: 700))
        let drag = PanelTitlebarDragView(frame: NSRect(x: 80, y: 656, width: 920, height: 44))
        container.addSubview(drag)
        window.contentView = container

        // Normal window: hitTest returns drag
        try expect(drag.hitTest(NSPoint(x: 500, y: 678)) === drag, "normal titlebar drag area must hit-test")

        // Fullscreen window: hitTest returns nil
        window.simulatedFullScreen = true
        try expect(drag.hitTest(NSPoint(x: 500, y: 678)) == nil, "fullscreen titlebar drag overlay must not intercept hits")
        window.simulatedFullScreen = false

        // Hidden drag area: hitTest returns nil
        drag.isHidden = true
        try expect(drag.hitTest(NSPoint(x: 500, y: 678)) == nil, "hidden titlebar drag overlay must not intercept hits")
        drag.isHidden = false

        // Double-click action resolution
        try expect(PanelTitlebarDragView.TitlebarDoubleClickAction.resolved(preference: nil) == .zoom, "default double-click preference must zoom")
        try expect(PanelTitlebarDragView.TitlebarDoubleClickAction.resolved(preference: "Maximize") == .zoom, "Maximize preference must zoom")
        try expect(PanelTitlebarDragView.TitlebarDoubleClickAction.resolved(preference: "Minimize") == .minimize, "Minimize preference must minimize")
        try expect(PanelTitlebarDragView.TitlebarDoubleClickAction.resolved(preference: "None") == .none, "None preference must do nothing")

        // Single click triggers performDrag; double click does NOT trigger performDrag
        let singleClick = NSEvent.mouseEvent(
            with: .leftMouseDown,
            location: NSPoint(x: 500, y: 678),
            modifierFlags: [],
            timestamp: 0,
            windowNumber: window.windowNumber,
            context: nil,
            eventNumber: 1,
            clickCount: 1,
            pressure: 1
        )!
        drag.mouseDown(with: singleClick)
        try expect(window.performDragCallCount == 1, "single click must perform window drag")

        let doubleClick = NSEvent.mouseEvent(
            with: .leftMouseDown,
            location: NSPoint(x: 500, y: 678),
            modifierFlags: [],
            timestamp: 0.1,
            windowNumber: window.windowNumber,
            context: nil,
            eventNumber: 2,
            clickCount: 2,
            pressure: 1
        )!
        drag.mouseDown(with: doubleClick)
        try expect(window.performDragCallCount == 1, "double click must not call performDrag")
        let expectedAction = PanelTitlebarDragView.TitlebarDoubleClickAction.resolved()
        switch expectedAction {
        case .zoom:
            try expect(window.zoomCallCount == 1, "double click must zoom when preference is zoom/default")
        case .minimize:
            try expect(window.miniaturizeCallCount == 1, "double click must minimize when preference is Minimize")
        case .none:
            try expect(window.zoomCallCount == 0 && window.miniaturizeCallCount == 0, "double click must be no-op when preference is None")
        }
    }

    private static func testOutgoingQueueCoalescingAndFrameSize() throws {
        try expect(
            NativeTerminalConnection.maxWireMessageSize == NativeTerminalWire.maxSnapshotBytes + 25,
            "WebSocket maximumMessageSize must accommodate 25-byte chunked 0x03 snapshot header"
        )
        try expect(NativeTerminalConnection.maxQueuedItems >= 1024, "outgoing queue cap should be raised above 128")

        var queue = NativeTerminalOutgoingQueue(maxItems: 64, maxBytes: 1024 * 1024)

        // Rapid burst of 500 resize-window messages coalesces down to 1 latest item
        for i in 1...500 {
            let msg = #"{"type":"resize-window","cols":\#(80 + i),"rows":24}"#
            let key = NativeTerminalConnection.coalesceKey(forControlJSON: msg)
            try expect(key == "resize-window", "resize-window must produce coalesce key")
            try expect(queue.enqueue(.message(msg, coalesceKey: key)), "coalesced resize burst must not overflow queue")
        }
        try expect(queue.items.count == 1, "500 resize-window events must coalesce to 1 queued message (got \(queue.items.count))")
        if case let .message(raw, _) = queue.items.first {
            try expect(raw.contains("\"cols\":580"), "coalesced resize-window must retain latest dimensions")
        } else {
            throw TestFailure(description: "expected message item")
        }

        // Per-pane resize-pane-size coalesces per paneId independently
        for cols in [40, 42, 44] {
            let m1 = #"{"type":"resize-pane-size","paneId":"%1","cols":\#(cols)}"#
            let m2 = #"{"type":"resize-pane-size","paneId":"%2","cols":\#(cols + 10)}"#
            try expect(queue.enqueue(.message(m1, coalesceKey: NativeTerminalConnection.coalesceKey(forControlJSON: m1))), "pane %1 resize enqueue failed")
            try expect(queue.enqueue(.message(m2, coalesceKey: NativeTerminalConnection.coalesceKey(forControlJSON: m2))), "pane %2 resize enqueue failed")
        }
        try expect(queue.items.count == 3, "distinct paneId resizes must coalesce independently (got \(queue.items.count))")

        // Input messages are NEVER coalesced
        try expect(queue.enqueue(.input(paneId: "%1", Data("a".utf8))), "input 'a' enqueue failed")
        try expect(queue.enqueue(.input(paneId: "%1", Data("b".utf8))), "input 'b' enqueue failed")
        try expect(queue.items.count == 5, "input items must never be coalesced")

        // Ack items coalesce per (paneId, fence)
        try expect(queue.enqueue(.ack(paneId: "%1", fence: 1, bytes: 100)), "first ack enqueue failed")
        try expect(queue.enqueue(.ack(paneId: "%1", fence: 1, bytes: 250)), "second ack enqueue failed")
        try expect(queue.enqueue(.ack(paneId: "%1", fence: 2, bytes: 50)), "new fence ack enqueue failed")
        try expect(queue.items.count == 7, "same-fence acks must merge while different fences stay separate (got \(queue.items.count))")
        if case let .ack(pane, fence, bytes) = queue.items[5] {
            try expect(pane == "%1" && fence == 1 && bytes == 350, "coalesced ack must sum bytes")
        } else {
            throw TestFailure(description: "expected merged ack item")
        }

        // Dequeue & finishInFlight accurately track byte budget
        while let item = queue.dequeue() {
            queue.finishInFlight(item)
        }
        try expect(queue.pendingBytes == 0 && queue.inFlightBytes == 0 && queue.totalBytes == 0, "drained queue must reset byte counters to 0")
    }

    @MainActor
    private static func testDesktopHelperWatchdogAndPolling() async throws {
        try expect(DesktopHelper.defaultTimeout(for: "inspect") == 15, "inspect default timeout should be 15s")

        // Watchdog timeout kills a hung helper subprocess quickly instead of blocking forever
        let temp = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: temp) }
        let runtime = temp.appendingPathComponent("runtime")
        try FileManager.default.createDirectory(at: runtime.appendingPathComponent("bin"), withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: runtime.appendingPathComponent("app/scripts"), withIntermediateDirectories: true)
        let executable = runtime.appendingPathComponent("bin/node")
        try "#!/bin/sh\nsleep 30\n".write(to: executable, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: executable.path)
        try "".write(to: runtime.appendingPathComponent("app/scripts/desktop-runtime.mjs"), atomically: true, encoding: .utf8)

        let startedAt = Date()
        var timedOut = false
        do {
            _ = try await DesktopHelper.run(
                command: "inspect",
                request: DesktopSetupRequest(dataDir: temp.appendingPathComponent("data").path, runtimePath: runtime.path),
                timeout: 0.25
            )
        } catch let error as DesktopHelperError {
            if case .timedOut = error { timedOut = true }
        }
        let elapsed = Date().timeIntervalSince(startedAt)
        try expect(timedOut, "hung DesktopHelper process must throw DesktopHelperError.timedOut")
        try expect(elapsed < 3.0, "watchdog must abort hung child promptly (took \(elapsed)s)")

        // Legacy service mode must NOT run the 1s/5s polling timer
        let legacyManager = DesktopSetupManager(environment: ["ANYMUX_URL": "http://127.0.0.1:7681/"])
        try expect(legacyManager.usesLegacyService, "ANYMUX_URL should activate legacy service mode")
        try expect(!legacyManager.shouldPollRefresh && !legacyManager.isPollingActive, "legacy service must not run periodic polling timer")

        // Managed mode: healthy & sheet closed stops polling; sheet open starts polling; backgrounding pauses polling
        let fastRuntime = temp.appendingPathComponent("fast-runtime")
        try FileManager.default.createDirectory(at: fastRuntime.appendingPathComponent("bin"), withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: fastRuntime.appendingPathComponent("app/scripts"), withIntermediateDirectories: true)
        let fastNode = fastRuntime.appendingPathComponent("bin/node")
        let initializedJSON = #"{"ok":true,"configuration":{"port":17681,"username":"admin","initialized":true},"status":{"endpoint":"http://127.0.0.1:17681/","panelState":"running","tmuxState":"running"}}"#
        try "#!/bin/sh\ncat >/dev/null\nprintf '%s' '\(initializedJSON)'\n".write(to: fastNode, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: fastNode.path)
        try "".write(to: fastRuntime.appendingPathComponent("app/scripts/desktop-runtime.mjs"), atomically: true, encoding: .utf8)

        let managed = DesktopSetupManager(environment: [
            "ANYMUX_DATA_DIR": temp.appendingPathComponent("managed-data").path,
            "ANYMUX_RUNTIME_DIR": fastRuntime.path,
        ])
        let ok = await managed.perform("initialize")
        try expect(ok && managed.isManaged && !managed.needsSetup, "managed fixture should initialize")
        try expect(!managed.shouldPollRefresh && !managed.isPollingActive, "healthy managed manager with closed sheet must not poll every 5s")

        managed.isPresented = true
        try expect(managed.shouldPollRefresh && managed.isPollingActive, "opening control center sheet should enable periodic refresh")

        managed.setAppBackgrounded(true)
        try expect(!managed.shouldPollRefresh && !managed.isPollingActive, "backgrounding app must pause periodic polling")

        managed.setAppBackgrounded(false)
        try expect(managed.shouldPollRefresh && managed.isPollingActive, "returning to foreground with sheet open must resume polling")

        managed.isPresented = false
        try expect(!managed.shouldPollRefresh && !managed.isPollingActive, "closing sheet must stop polling timer")
    }

    @MainActor
    private static func testMacPermissionsActivationGuard() throws {
        @MainActor
        final class UIState {
            var active = false
        }
        let uiState = UIState()
        let manager = MacPermissionsManager(shouldRefreshOnActivate: { uiState.active })
        try expect(!manager.isRefreshing && manager.statuses.isEmpty, "init must not eagerly probe TCC/Automation when permissions UI is inactive")
        try expect(!manager.handleDidBecomeActive(), "didBecomeActive must not probe TCC/Automation when permissions UI is inactive")

        uiState.active = true
        try expect(manager.handleDidBecomeActive(), "didBecomeActive must refresh when permissions UI is active")
    }
}
