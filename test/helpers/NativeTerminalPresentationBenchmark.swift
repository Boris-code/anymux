import AppKit
import CoreMedia
import ScreenCaptureKit

private struct ProbeError: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}

private enum Swatch: Int, CaseIterable {
    case red, green, blue, magenta, yellow

    var key: CGKeyCode { [0, 1, 2, 3, 15][rawValue] }

    static func read(b: UInt8, g: UInt8, r: UInt8) -> Swatch? {
        let high: UInt8 = 180
        let low: UInt8 = 100
        if r > high && g < low && b < low { return .red }
        if g > high && r < low && b < low { return .green }
        if b > high && g < low && r < low { return .blue }
        if r > high && b > high && g < low { return .magenta }
        if r > high && g > high && b < low { return .yellow }
        return nil
    }
}

private struct Frame {
    let displayTime: UInt64
    let hash: UInt64
    let swatch: Swatch?
    let location: CGPoint?
}

private final class ScreenFrames: NSObject, SCStreamOutput, @unchecked Sendable {
    private let lock = NSLock()
    private var frames: [Frame] = []
    private var latestPixels: CVPixelBuffer?

    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of outputType: SCStreamOutputType) {
        guard outputType == .screen,
              let info = (CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]])?.first,
              (info[.status] as? NSNumber)?.intValue == SCFrameStatus.complete.rawValue,
              let ticks = (info[.displayTime] as? NSNumber)?.uint64Value, ticks > 0,
              let buffer = sample.imageBuffer else { return }

        CVPixelBufferLockBaseAddress(buffer, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
        guard let base = CVPixelBufferGetBaseAddress(buffer) else { return }
        let pixels = base.assumingMemoryBound(to: UInt8.self)
        let width = CVPixelBufferGetWidth(buffer)
        let height = CVPixelBufferGetHeight(buffer)
        let bytesPerRow = CVPixelBufferGetBytesPerRow(buffer)
        let len = Swatch.allCases.count
        var count = Array(repeating: 0, count: len)
        var xs = count
        var ys = count
        var hash: UInt64 = 14695981039346656037

        // The workload swatch is near pane 0's upper-left. Sample canvas pixels,
        // excluding the window's right pane and bottom status chrome.
        for y in stride(from: height / 18, to: height / 2, by: 4) {
            for x in stride(from: width / 50, to: width / 2, by: 4) {
                let i = y * bytesPerRow + 4 * x
                let b = pixels[i], g = pixels[i + 1], r = pixels[i + 2]
                hash = (hash ^ UInt64(b) ^ UInt64(g) << 8 ^ UInt64(r) << 16) &* 1099511628211
                if let swatch = Swatch.read(b: b, g: g, r: r) {
                    let slot = swatch.rawValue
                    count[slot] += 1
                    xs[slot] += x
                    ys[slot] += y
                }
            }
        }
        let slot = count.indices.max(by: { count[$0] < count[$1] })!
        let swatch = count[slot] >= 30 ? Swatch(rawValue: slot) : nil
        let point = swatch.map { _ in CGPoint(x: Double(xs[slot]) / Double(count[slot] * width),
                                               y: Double(ys[slot]) / Double(count[slot] * height)) }
        let frame = Frame(displayTime: ticks, hash: hash, swatch: swatch, location: point)
        lock.withLock {
            frames.append(frame)
            latestPixels = buffer
        }
    }

    func snapshot() -> [Frame] { lock.withLock { frames } }

    func saveFinalScreenshot(_ url: URL) throws {
        guard let pixels = lock.withLock({ latestPixels }) else { throw ProbeError("no final frame pixels") }
        let image = CIImage(cvPixelBuffer: pixels)
        let context = CIContext(options: [.useSoftwareRenderer: true])
        guard let rendered = context.createCGImage(image, from: image.extent) else { throw ProbeError("cannot recover final frame pixels") }
        let bitmap = NSBitmapImageRep(cgImage: rendered)
        guard let png = bitmap.representation(using: .png, properties: [:]) else { throw ProbeError("cannot encode final frame") }
        try png.write(to: url, options: .atomic)
    }

    func wait(for swatch: Swatch?, after ticks: UInt64, timeoutMilliseconds: Int) async throws -> Frame? {
        let deadline = ContinuousClock.now.advanced(by: .milliseconds(timeoutMilliseconds))
        while ContinuousClock.now < deadline {
            let found = lock.withLock { frames.reversed().prefix(while: { $0.displayTime > ticks }).last { $0.swatch == swatch } }
            if let found { return found }
            try await Task.sleep(for: .milliseconds(4))
        }
        return nil
    }
}

private struct Fixture: Decodable {
    let loopbackURL: URL
    let panes: [String]

    func call(_ endpoint: String, parameters: [String: Int]? = nil) async throws -> [String: Any] {
        var request = URLRequest(url: URL(string: "/__fixture/" + endpoint, relativeTo: loopbackURL)!)
        // Control-plane probes can stall independently of the 500 ms echo deadline.
        request.timeoutInterval = 8
        if let parameters {
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: parameters)
        }
        let (bytes, response) = try await URLSession.shared.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200,
              let result = try JSONSerialization.jsonObject(with: bytes) as? [String: Any] else {
            throw ProbeError("fixture endpoint \(endpoint) failed")
        }
        return result
    }
}

private func quantile(_ inputs: [Double], _ pct: Double) -> Any {
    guard !inputs.isEmpty else { return NSNull() }
    let sorted = inputs.sorted()
    return sorted[max(0, Int(ceil(Double(sorted.count) * pct)) - 1)]
}

private func milliseconds(_ ticks: UInt64) -> Double {
    var timebase = mach_timebase_info_data_t()
    mach_timebase_info(&timebase)
    return Double(ticks) * Double(timebase.numer) / Double(timebase.denom) / 1_000_000
}

private func sendKey(_ code: CGKeyCode, to pid: pid_t, flags: CGEventFlags = []) -> UInt64 {
    let source = CGEventSource(stateID: .privateState)
    let pressed = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true)
    let released = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false)
    let keyMap: [CGKeyCode: String] = [0: "a", 1: "s", 2: "d", 3: "f", 11: "b", 15: "r", 40: "k"]
    if let letter = keyMap[code] {
        let units = Array(letter.utf16)
        pressed?.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
        released?.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
    }
    pressed?.flags = flags
    released?.flags = flags
    let sent = mach_absolute_time()
    pressed?.postToPid(pid)
    released?.postToPid(pid)
    return sent
}

@MainActor private func focus(_ location: CGPoint, window: SCWindow, pid: pid_t, throughHID: Bool = false) {
    let frame = window.frame
    let point = CGPoint(x: frame.minX + location.x * frame.width, y: frame.minY + location.y * frame.height)
    for type: CGEventType in throughHID ? [.mouseMoved, .leftMouseDown, .leftMouseUp] : [.leftMouseDown, .leftMouseUp] {
        let event = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: .left)
        event?.setIntegerValueField(.mouseEventClickState, value: 1)
        event?.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(window.windowID))
        event?.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(window.windowID))
        if throughHID {
            guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { return }
            event?.post(tap: .cghidEventTap)
        } else {
            event?.postToPid(pid)
        }
    }
}

private func resize(_ window: AXUIElement, width: CGFloat, height: CGFloat) -> Bool {
    var size = CGSize(width: width, height: height)
    guard let value = AXValueCreate(.cgSize, &size) else { return false }
    return AXUIElementSetAttributeValue(window, kAXSizeAttribute as CFString, value) == .success
}

private func resizableWindow(_ pid: pid_t) -> AXUIElement? {
    var raw: CFTypeRef?
    guard AXUIElementCopyAttributeValue(AXUIElementCreateApplication(pid), kAXWindowsAttribute as CFString, &raw) == .success else { return nil }
    return (raw as? [AXUIElement])?.first
}

private func axAttribute(_ element: AXUIElement, _ attribute: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success ? value : nil
}

private func axChildren(_ element: AXUIElement) -> [AXUIElement] {
    axAttribute(element, kAXChildrenAttribute) as? [AXUIElement] ?? []
}

private func rendererMenuItem(in root: AXUIElement, depth: Int = 3) -> AXUIElement? {
    if axAttribute(root, kAXTitleAttribute) as? String == "原生 Metal 终端渲染" { return root }
    guard depth > 0 else { return nil }
    return axChildren(root).lazy.compactMap { rendererMenuItem(in: $0, depth: depth - 1) }.first
}

@MainActor private func pressRendererMenu(in pid: pid_t) async throws {
    let app = AXUIElementCreateApplication(pid)
    guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid,
          let menuBar = axAttribute(app, kAXMenuBarAttribute), CFGetTypeID(menuBar) == AXUIElementGetTypeID() else {
        throw ProbeError("renderer menu isn't available on the frontmost test app")
    }
    let menus = axChildren(menuBar as! AXUIElement)
    let viewTitles = ["View", "显示", "視圖", "檢視", "查看"]
    guard let menu = menus.first(where: { rendererMenuItem(in: $0) != nil })
            ?? menus.first(where: { viewTitles.contains(axAttribute($0, kAXTitleAttribute) as? String ?? "") }) else {
        throw ProbeError("couldn't find the isolated app menu containing the renderer setting")
    }
    guard AXUIElementPerformAction(menu, kAXPressAction as CFString) == .success else { throw ProbeError("couldn't open renderer menu") }
    try await Task.sleep(for: .milliseconds(100))
    guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid,
          let item = rendererMenuItem(in: menu), AXUIElementPerformAction(item, kAXPressAction as CFString) == .success else {
        throw ProbeError("couldn't invoke the native renderer toggle menu item")
    }
}

@main private struct NativeTerminalPresentationBenchmark {
    @MainActor static func main() async {
        do { try await run() }
        catch {
            FileHandle.standardError.write(Data((error.localizedDescription + "\n").utf8))
            exit(1)
        }
    }

    @MainActor private static func run() async throws {
        let args = CommandLine.arguments
        let permission = ["screenRecording": CGPreflightScreenCaptureAccess(), "postEvents": CGPreflightPostEventAccess(),
                          "accessibility": AXIsProcessTrusted()]
        if args.dropFirst() == ["--preflight"] {
            print(String(decoding: try JSONSerialization.data(withJSONObject: permission, options: .sortedKeys), as: UTF8.self))
            return
        }
        guard args.count == 6, let pid = pid_t(args[1]), pid > 0, let samples = Int(args[4]), samples > 0,
              let burstMs = Int(args[5]), burstMs > 0 else {
            throw ProbeError("usage: benchmark <app-pid> <fixture-json> metal|xterm <samples> <burst-ms>")
        }
        guard permission["screenRecording"] == true else { throw ProbeError("ScreenCaptureKit needs Screen Recording permission for this process") }
        _ = NSApplication.shared
        let fixture = try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: URL(fileURLWithPath: args[2])))
        let metal = args[3] == "metal"
        let window = try await waitForWindow(pid)
        let filter = SCContentFilter(desktopIndependentWindow: window)
        let cfg = SCStreamConfiguration()
        cfg.width = 960
        cfg.height = Int(960 * window.frame.height / window.frame.width)
        cfg.pixelFormat = kCVPixelFormatType_32BGRA
        cfg.colorSpaceName = CGColorSpace.sRGB
        cfg.showsCursor = false
        cfg.minimumFrameInterval = CMTime(value: 1, timescale: 120)
        cfg.queueDepth = 5
        let frames = ScreenFrames()
        let stream = SCStream(filter: filter, configuration: cfg, delegate: nil)
        try stream.addStreamOutput(frames, type: .screen, sampleHandlerQueue: DispatchQueue(label: "terminal.presentation"))
        try await stream.startCapture()
        do {
            let ready = try await waitForWorkbench(fixture, metal: metal)
            _ = NSRunningApplication(processIdentifier: pid)?.activate()
            guard let initial = try await frames.wait(for: .yellow, after: 0, timeoutMilliseconds: 5_000), let point = initial.location else {
                let debug = try await fixture.call("status")
                throw ProbeError("workbench ready but the initial yellow PTY swatch was never presented. \(debug)")
            }
            if metal || !(ready["focus"] as? String ?? "").contains("xterm-helper-textarea") {
                focus(point, window: window, pid: pid)
            }
            try await Task.sleep(for: .milliseconds(250))
            var interactions: [String: Any]?
            var rendererSwitch: [String: Any]?
            let environment = ProcessInfo.processInfo.environment
            if !metal && environment["ANYMUX_BENCHMARK_SWITCH_RENDERER"] == "1" {
                let evidence = try await checkRendererSwitch(fixture, ready: ready, primaryPoint: point, window: window, pid: pid, frames: frames)
                interactions = evidence.interactions
                rendererSwitch = evidence.switching
            } else if metal && environment["ANYMUX_BENCHMARK_INTERACTION_SMOKE"] == "1" {
                interactions = try await checkSecondaryPane(fixture, ready: ready, primaryPoint: point, window: window, pid: pid, frames: frames)
            }
            var previous = Swatch.yellow
            var latencies: [Double] = []
            var misses = 0
            var seed: UInt32 = 0x51303912
            func random() -> UInt32 {
                seed = seed &* 1664525 &+ 1013904223
                return seed >> 8
            }
            for _ in 0..<samples {
                try await Task.sleep(for: .milliseconds(25 + Int(random() % 76)))
                let candidates = Swatch.allCases.filter { $0 != previous && $0 != .yellow }
                let next = candidates[Int(random() % UInt32(candidates.count))]
                let sent = sendKey(next.key, to: pid)
                if let frame = try await frames.wait(for: next, after: sent, timeoutMilliseconds: 500) {
                    latencies.append(milliseconds(frame.displayTime - sent))
                    previous = next
                } else {
                    misses += 1
                    if misses == 4 && latencies.isEmpty {
                        let debug = try await fixture.call("status")
                        let observed = frames.snapshot().suffix(10).map { "\($0.displayTime):\(String(describing: $0.swatch))" }
                        throw ProbeError("AppKit-targeted input produced zero matching presented swatches. Sent at \(sent), latest frames \(observed). \(debug)")
                    }
                }
            }
            let before = try await fixture.call("status")
            let axWindow = permission["accessibility"] == true ? resizableWindow(pid) : nil
            let useAXResize = axWindow.map { resize($0, width: window.frame.width, height: window.frame.height) } ?? false
            print("{\"phase\":\"burst\"}")
            fflush(stdout)
            let start = sendKey(11, to: pid) // B starts the fixed-duration burst in the raw-mode PTY.
            var grids = Set<String>()
            let began = ContinuousClock.now
            var i = 0
            while ContinuousClock.now - began < .milliseconds(burstMs) {
                if useAXResize, let axWindow {
                    let width = window.frame.width - CGFloat((i % 5) * 24)
                    let height = window.frame.height - CGFloat((i % 4) * 20)
                    guard resize(axWindow, width: width, height: height) else { throw ProbeError("AppKit window resize failed") }
                } else {
                    _ = try await fixture.call("resize", parameters: ["cols": 100 + i % 5 * 5, "rows": 28 + i % 4])
                }
                let state = try await fixture.call("status")
                grids.insert((state["geometry"] as? [String] ?? []).joined(separator: ","))
                i += 1
                try await Task.sleep(for: .milliseconds(230))
            }
            guard let final = try await frames.wait(for: .yellow, after: start, timeoutMilliseconds: 5_000) else {
                throw ProbeError("burst ended without the final presented yellow swatch")
            }
            try await Task.sleep(for: .milliseconds(300))
            let after = try await fixture.call("status")
            let capture = after["capture"] as? String ?? ""
            let marker = "ANYMUX END PRIMARY 中文 日本語 한글 e\u{0301}"
            guard capture.contains(marker), grids.count > 1 else { throw ProbeError("burst fidelity or continuous resize failed") }
            let screenshot = URL(fileURLWithPath: args[2]).deletingPathExtension().appendingPathExtension("png")
            try frames.saveFinalScreenshot(screenshot)
            let endPage = after["page"] as? [String: Any]
            let endPanes = endPage?["panes"] as? [[String: Any]] ?? []
            let renderedText = endPanes.first { $0["id"] as? String == fixture.panes[0] }?["final"] as? String
            if !metal && renderedText?.contains(marker) != true { throw ProbeError("xterm viewport did not retain the CJK/combining-character final marker") }

            let windowFrames = frames.snapshot().filter { $0.displayTime >= start && $0.displayTime <= final.displayTime }
            var changed: [Frame] = []
            for frame in windowFrames where changed.last?.hash != frame.hash { changed.append(frame) }
            let intervals = zip(changed, changed.dropFirst()).map { milliseconds($1.displayTime - $0.displayTime) }
            let result: [String: Any] = [
                "renderer": args[3], "permission": permission, "before": before, "after": after,
                "pageReady": ready, "latencyMs": ["p50": quantile(latencies, 0.50), "p95": quantile(latencies, 0.95), "p99": quantile(latencies, 0.99)],
                "rawLatenciesMs": latencies, "samples": samples, "missedEchoFrames": misses,
                "burstElapsedMs": milliseconds(final.displayTime - start), "capturedCompleteFrames": windowFrames.count,
                "visuallyChangedFrames": changed.count, "changedFrameIntervalP95Ms": quantile(intervals, 0.95),
                "distinctTmuxGrids": grids.count, "requestedResizes": i,
                "resizeSource": useAXResize ? "AppKit window via Accessibility" : "private tmux window",
                "interactions": interactions as Any? ?? NSNull(),
                "rendererSwitch": rendererSwitch as Any? ?? NSNull(),
                "fidelity": ["tmuxText": capture.contains(marker), "presentedFinalSwatch": true,
                             "xtermViewportText": metal ? NSNull() : (renderedText?.contains(marker) == true) as Any,
                             "screenshot": screenshot.path],
            ]
            try await stream.stopCapture()
            print(String(decoding: try JSONSerialization.data(withJSONObject: result, options: .sortedKeys), as: UTF8.self))
        } catch {
            let screenshot = URL(fileURLWithPath: args[2]).deletingPathExtension().appendingPathExtension("failed.png")
            try? frames.saveFinalScreenshot(screenshot)
            try? await stream.stopCapture()
            throw error
        }
    }

    @MainActor private static func checkRendererSwitch(_ fixture: Fixture, ready: [String: Any], primaryPoint: CGPoint,
                                                        window: SCWindow, pid: pid_t, frames: ScreenFrames) async throws
      -> (interactions: [String: Any], switching: [String: Any]) {
        guard let route = ready["route"] as? String, let documentID = ready["documentID"] as? String else {
            throw ProbeError("Web startup did not identify its workbench page")
        }
        try await pressRendererMenu(in: pid)
        let native = try await waitForWorkbench(fixture, metal: true)
        guard native["route"] as? String == route, native["documentID"] as? String == documentID else {
            throw ProbeError("enabling Metal changed the workbench document or route")
        }

        let interactions = try await checkSecondaryPane(fixture, ready: native, primaryPoint: primaryPoint, window: window, pid: pid, frames: frames)
        guard interactions["workbenchModalOpened"] as? Bool == true, interactions["nativeSwatchOccluded"] as? Bool == true else {
            throw ProbeError("command palette wasn't verified over the native surface")
        }

        try await pressRendererMenu(in: pid)
        let web = try await waitForWorkbench(fixture, metal: false)
        guard web["route"] as? String == route, web["documentID"] as? String == documentID else {
            throw ProbeError("disabling Metal changed the workbench document or route")
        }
        let restored = try await waitForInteraction(fixture) { page in
            let panes = page["panes"] as? [[String: Any]] ?? []
            return panes.count == fixture.panes.count
                && panes.allSatisfy { $0["xterm"] as? Bool == true && $0["native"] as? Bool == false }
                && panes.contains { $0["id"] as? String == fixture.panes[1] && $0["key"] as? String == "KEY d SECONDARY" }
        }
        guard restored != nil else { throw ProbeError("the web renderer didn't restore the second pane's native-entered text") }
        focus(primaryPoint, window: window, pid: pid, throughHID: true)
        return (interactions, ["startedWithWebGL": true, "enabledMetalThroughMenu": true, "restoredWebGLThroughMenu": true,
                               "sameWorkbenchRoute": true, "sameWebDocument": true, "secondaryTextRestored": true, "route": route])
    }

    @MainActor private static func checkSecondaryPane(_ fixture: Fixture, ready: [String: Any], primaryPoint: CGPoint,
                                           window: SCWindow, pid: pid_t, frames: ScreenFrames) async throws -> [String: Any] {
        let expected = fixture.panes[1]
        guard let panes = ready["panes"] as? [[String: Any]],
              let other = panes.first(where: { $0["id"] as? String == expected }),
              let x = other["x"] as? Double, let y = other["y"] as? Double,
              let width = other["width"] as? Double, let height = other["height"] as? Double,
              let viewport = ready["viewport"] as? [String: Double], let vw = viewport["width"], let vh = viewport["height"] else {
            throw ProbeError("missing second pane geometry for interaction smoke")
        }
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { throw ProbeError("isolated benchmark app is not frontmost") }
        focus(CGPoint(x: (x + width / 2) / vw, y: (y + height / 2) / vh), window: window, pid: pid, throughHID: true)
        let selected = try await waitForInteraction(fixture) { page in
            page["active"] as? String == expected && (page["source"] as? [String: Any])?["paneId"] as? String == expected
        }
        guard selected != nil else {
            let page = try await fixture.call("interaction")["page"] as? [String: Any]
            throw ProbeError("second AppKit pane click didn't set the workbench focus/source; active \(String(describing: page?["active"])), source \(String(describing: page?["source"]))")
        }
        _ = sendKey(2, to: pid)
        try await Task.sleep(for: .milliseconds(300))
        let captures = try await fixture.call("interaction")
        let secondary = captures["secondary"] as? String ?? ""
        let primary = captures["primary"] as? String ?? ""
        guard secondary.contains("KEY d SECONDARY"), !primary.contains("KEY d PRIMARY") else {
            throw ProbeError("input wasn't isolated to the focused second pane")
        }

        let modalKey = sendKey(40, to: pid, flags: .maskCommand)
        let modal = try await waitForInteraction(fixture) { $0["modal"] as? Bool == true } != nil
        let occluded = modal ? try await frames.wait(for: nil, after: modalKey, timeoutMilliseconds: 800) != nil : false
        if modal {
            _ = sendKey(53, to: pid)
            _ = try await waitForInteraction(fixture) { $0["modal"] as? Bool == false }
        }
        focus(primaryPoint, window: window, pid: pid, throughHID: true)
        guard try await waitForInteraction(fixture, matching: { $0["active"] as? String == fixture.panes[0] }) != nil else {
            throw ProbeError("couldn't return to the first pane for timing")
        }
        return ["secondaryFocusedInWorkbench": true, "secondaryReceivedKey": true, "primaryUnchanged": true,
                "workbenchModalOpened": modal, "nativeSwatchOccluded": occluded]
    }

    private static func waitForInteraction(_ fixture: Fixture, matching: ([String: Any]) -> Bool) async throws -> [String: Any]? {
        for _ in 0..<15 {
            let state = try await fixture.call("interaction")
            if let page = state["page"] as? [String: Any], matching(page) { return state }
            try await Task.sleep(for: .milliseconds(100))
        }
        return nil
    }

    @MainActor private static func waitForWindow(_ pid: pid_t) async throws -> SCWindow {
        var candidates: [String] = []
        for attempt in 0..<200 {
            if attempt % 20 == 0 { _ = NSRunningApplication(processIdentifier: pid)?.activate() }
            let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
            let owned = content.windows.filter { $0.owningApplication?.processID == pid }
            candidates = owned.map { "\($0.windowID): \($0.frame.width)x\($0.frame.height)" }
            if let window = owned.first(where: { $0.frame.width > 600 && $0.frame.height > 400 }) { return window }
            if kill(pid, 0) == -1 && errno == ESRCH { throw ProbeError("fixture application PID \(pid) exited before opening a window") }
            try await Task.sleep(for: .milliseconds(100))
        }
        throw ProbeError("no capturable workbench window belongs to application PID \(pid). Detected windows \(candidates)")
    }

    private static func waitForWorkbench(_ fixture: Fixture, metal: Bool) async throws -> [String: Any] {
        var last: [String: Any] = [:]
        for _ in 0..<120 {
            let state = try await fixture.call("page")
            if let page = state["page"] as? [String: Any] {
                last = page
                let panes = page["panes"] as? [[String: Any]] ?? []
                let active = panes.first { $0["id"] as? String == fixture.panes[0] }
                if (page["route"] as? String)?.hasPrefix("#/workbench/") == true && panes.count == fixture.panes.count,
                    metal ? panes.allSatisfy({ $0["native"] as? Bool == true && $0["xterm"] as? Bool == false })
                          : active?["xterm"] as? Bool == true && active?["webgl"] as? Bool == true {
                    return page
                }
            }
            try await Task.sleep(for: .milliseconds(100))
        }
        throw ProbeError("workbench did not mount the requested renderer: \(last)")
    }
}
