import AppKit
import Foundation
import WebKit

private enum SelfTestError: Error, CustomStringConvertible {
    case failed(String)

    var description: String {
        switch self {
        case let .failed(message): message
        }
    }
}

private func expect(_ condition: @autoclosure () -> Bool, _ message: String) throws {
    guard condition() else { throw SelfTestError.failed(message) }
}

private func testEndpointResolution() throws {
    let directory = FileManager.default.temporaryDirectory
        .appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }

    let certificateDER = Data([0x30, 0x03, 0x02, 0x01, 0x01])
    let certificateURL = directory.appendingPathComponent("cert.der")
    try certificateDER.write(to: certificateURL)
    let plistURL = directory.appendingPathComponent("panel.plist")
    let plist: [String: Any] = [
        "EnvironmentVariables": [
            "PORT": "9443",
            "HOST": "0.0.0.0",
            "TLS_CERT": certificateURL.path,
        ],
    ]
    let data = try PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0)
    try data.write(to: plistURL)

    let endpoint = PanelEndpointResolver.resolve(environment: [:], launchAgentURL: plistURL)
    try expect(endpoint.url.absoluteString == "https://127.0.0.1:9443/", "TLS endpoint resolution failed")
    try expect(endpoint.pinnedCertificateDER == certificateDER, "certificate pin loading failed")
    try expect(endpoint.certificatePath == certificateURL.path, "certificate path loading failed")

    let envFileURL = directory.appendingPathComponent("service.env")
    try "PORT=18443\nTLS_CERT=\"\(certificateURL.path)\"\n".write(to: envFileURL, atomically: true, encoding: .utf8)
    let envPlistURL = directory.appendingPathComponent("panel-env.plist")
    let envPlist: [String: Any] = [
        "EnvironmentVariables": [
            "ANYMUX_ENV_FILE": envFileURL.path,
        ],
    ]
    let envData = try PropertyListSerialization.data(fromPropertyList: envPlist, format: .xml, options: 0)
    try envData.write(to: envPlistURL)
    let envEndpoint = PanelEndpointResolver.resolve(environment: [:], launchAgentURL: envPlistURL)
    try expect(envEndpoint.url.absoluteString == "https://127.0.0.1:18443/", "ANYMUX_ENV_FILE port resolution failed")
    try expect(envEndpoint.pinnedCertificateDER == certificateDER, "ANYMUX_ENV_FILE cert pin resolution failed")

    let localEndpointURL = directory.appendingPathComponent("local-endpoint.json")
    try #"{"url":"http://127.0.0.1:18444/","externalPort":18443}"#.write(to: localEndpointURL, atomically: true, encoding: .utf8)
    let localEndpoint = PanelEndpointResolver.resolve(
        environment: [:],
        launchAgentURL: envPlistURL,
        localEndpointURL: localEndpointURL
    )
    try expect(localEndpoint.url.absoluteString == "http://127.0.0.1:18444/", "local-endpoint.json loopback resolution failed")
    try expect(localEndpoint.pinnedCertificateDER == certificateDER, "local endpoint should retain TLS fallback pin")

    let fallbackEndpoint = PanelEndpointResolver.resolve(
        environment: [:],
        launchAgentURL: envPlistURL,
        localEndpointURL: localEndpointURL,
        preferLocalLoopback: false
    )
    try expect(fallbackEndpoint.url.absoluteString == "https://127.0.0.1:18443/", "TLS fallback resolution failed")

    try #"{"url":"http://127.0.0.1:18444/","externalPort":9999}"#.write(to: localEndpointURL, atomically: true, encoding: .utf8)
    let mismatchEndpoint = PanelEndpointResolver.resolve(
        environment: [:],
        launchAgentURL: envPlistURL,
        localEndpointURL: localEndpointURL
    )
    try expect(mismatchEndpoint.url.absoluteString == "https://127.0.0.1:18443/", "mismatched externalPort must be ignored")

    try #"{"url":"http://192.168.1.50:18444/","externalPort":18443}"#.write(to: localEndpointURL, atomically: true, encoding: .utf8)
    let nonLoopbackEndpoint = PanelEndpointResolver.resolve(
        environment: [:],
        launchAgentURL: envPlistURL,
        localEndpointURL: localEndpointURL
    )
    try expect(nonLoopbackEndpoint.url.absoluteString == "https://127.0.0.1:18443/", "non-loopback local-endpoint.json must be rejected")

    try #"{"url":"http://127.0.0.1:18444/","externalPort":18443}"#.write(to: localEndpointURL, atomically: true, encoding: .utf8)
    let disabledEnvFile = directory.appendingPathComponent("service-disabled-local.env")
    try "PORT=18443\nLOCAL_PORT=0\nTLS_CERT=\"\(certificateURL.path)\"\n".write(to: disabledEnvFile, atomically: true, encoding: .utf8)
    let disabledPlistURL = directory.appendingPathComponent("panel-disabled-local.plist")
    let disabledPlistData = try PropertyListSerialization.data(
        fromPropertyList: ["EnvironmentVariables": ["ANYMUX_ENV_FILE": disabledEnvFile.path]],
        format: .xml,
        options: 0
    )
    try disabledPlistData.write(to: disabledPlistURL)
    let disabledEndpoint = PanelEndpointResolver.resolve(
        environment: [:],
        launchAgentURL: disabledPlistURL,
        localEndpointURL: localEndpointURL
    )
    try expect(disabledEndpoint.url.absoluteString == "https://127.0.0.1:18443/", "LOCAL_PORT=0 must disable local loopback")

    let override = PanelEndpointResolver.resolve(
        environment: ["ANYMUX_URL": "http://localhost:8080"],
        launchAgentURL: plistURL,
        localEndpointURL: localEndpointURL
    )
    try expect(override.url.absoluteString == "http://localhost:8080/", "URL override failed")
    try expect(PanelEndpointResolver.normalizedURL("file:///tmp/panel") == nil, "unsafe URL scheme accepted")
    try expect(PanelEndpointResolver.normalizedURL("not a url") == nil, "invalid URL accepted")
    try expect(PanelEndpointResolver.isLoopback("127.0.0.1"), "IPv4 loopback rejected")
    try expect(PanelEndpointResolver.isLoopback("LOCALHOST"), "localhost rejected")
    try expect(PanelEndpointResolver.isLoopback("::1"), "IPv6 loopback rejected")
    try expect(!PanelEndpointResolver.isLoopback("192.168.1.10"), "LAN host accepted as loopback")
    try expect(
        PanelEndpointResolver.isSameOrigin(
            URL(string: "https://127.0.0.1:9443/terminal.html")!,
            as: endpoint.url
        ),
        "same-origin panel URL rejected"
    )
    try expect(
        !PanelEndpointResolver.isSameOrigin(
            URL(string: "https://example.com/terminal.html")!,
            as: endpoint.url
        ),
        "external origin accepted"
    )
    try expect(
        PanelEndpointResolver.isSameOrigin(
            URL(string: "http://localhost/path")!,
            as: URL(string: "http://localhost:80/")!
        ),
        "default HTTP port did not match explicit port"
    )

    let rootEndpoint = URL(string: "https://127.0.0.1:9443/")!
    for allowed in ["/", "/index.html", "/login.html?next=%23%2Fservers", "/#/servers/local"] {
        try expect(
            PanelEndpointResolver.isAllowedPrimaryDocument(
                URL(string: "https://127.0.0.1:9443\(allowed)")!,
                as: rootEndpoint
            ),
            "allowed primary document rejected: \(allowed)"
        )
    }
    for blocked in ["/research/note.md", "/api/files/raw", "/terminal.html"] {
        try expect(
            !PanelEndpointResolver.isAllowedPrimaryDocument(
                URL(string: "https://127.0.0.1:9443\(blocked)")!,
                as: rootEndpoint
            ),
            "unexpected primary document accepted: \(blocked)"
        )
    }
    try expect(
        !PanelEndpointResolver.isAllowedPrimaryDocument(
            URL(string: "https://example.com/")!, as: rootEndpoint
        ),
        "cross-origin primary document accepted"
    )

    let baseEndpoint = URL(string: "https://panel.test/base/")!
    try expect(
        PanelEndpointResolver.isAllowedPrimaryDocument(
            URL(string: "https://panel.test/base/login.html")!, as: baseEndpoint
        ),
        "base-path login document rejected"
    )
    try expect(
        !PanelEndpointResolver.isAllowedPrimaryDocument(
            URL(string: "https://panel.test/research/note.md")!, as: baseEndpoint
        ),
        "path outside base accepted"
    )
}

private func testServiceStateParsing() throws {
    try expect(
        ServiceInspector.parseLaunchctlOutput("state = running\npid = 42") == .running,
        "running launchd state was not recognized"
    )
    try expect(
        ServiceInspector.parseLaunchctlOutput("state = exited\nlast exit code = 1") == .stopped,
        "stopped launchd state was not recognized"
    )
    try expect(ServiceInspector.parseLaunchctlOutput("") == .unavailable, "empty state should be unavailable")
}

@MainActor
private func testTitlebarDragHitTesting() throws {
    let container = NSView(frame: NSRect(x: 0, y: 0, width: 1200, height: 800))
    let drag = PanelTitlebarDragView(frame: NSRect(x: 80, y: 756, width: 1120, height: 44))
    container.addSubview(drag)
    try expect(drag.acceptsFirstMouse(for: nil), "titlebar drag view must accept first mouse on inactive windows")
    try expect(drag.mouseDownCanMoveWindow, "titlebar drag view must allow window background dragging")
    drag.exclusions = [NSRect(x: 4, y: 8, width: 28, height: 28)]
    try expect(drag.hitTest(NSPoint(x: 500, y: 778)) === drag, "blank titlebar must receive native dragging")
    try expect(drag.hitTest(NSPoint(x: 100, y: 778)) == nil, "sidebar button must remain clickable")
    try expect(drag.hitTest(NSPoint(x: 500, y: 730)) == nil, "content below titlebar must remain clickable")
    drag.exclusions = [NSRect(x: 4, y: 8, width: 28, height: 28), NSRect(x: 400, y: 8, width: 28, height: 28)]
    try expect(drag.hitTest(NSPoint(x: 500, y: 778)) == nil, "new toolbar controls must be excluded")
    drag.frame.size.height = 0
    try expect(drag.hitTest(NSPoint(x: 500, y: 778)) == nil, "hidden titlebar must not intercept modal clicks")

    let payload = TitlebarDragRegionsPayload(body: [
        "height": 42.0,
        "viewportWidth": 1280.0,
        "exclusions": [
            ["x": 120.0, "y": 6.0, "width": 30.0, "height": 30.0],
        ],
    ])
    try expect(payload != nil, "valid titlebarDragRegions payload must parse")
    try expect(payload!.resolved(forViewWidth: 0) == nil, "zero-width layout must defer resolving drag regions")
    let resolved = payload!.resolved(forViewWidth: 1280.0)
    try expect(resolved != nil, "non-zero layout must resolve drag regions")
    try expect(resolved!.height == 42.0, "resolved titlebar height must match unscaled height")
    try expect(resolved!.exclusions == [NSRect(x: 40, y: 6, width: 30, height: 30)], "resolved exclusion must subtract 80pt traffic-light inset")

    let scaled = payload!.resolved(forViewWidth: 640.0)
    try expect(scaled?.height == 21.0, "resolved height must re-scale with view width")
    try expect(scaled?.exclusions == [NSRect(x: -20, y: 3, width: 15, height: 15)], "resolved exclusions must re-scale with view width")

    let eightyExclusions = (0..<80).map { i in
        ["x": Double(100 + i), "y": 6.0, "width": 10.0, "height": 20.0]
    }
    try expect(
        TitlebarDragRegionsPayload(body: [
            "height": 42.0,
            "viewportWidth": 1280.0,
            "exclusions": eightyExclusions,
        ]) != nil,
        "payload with >64 and <=256 exclusions must still be accepted"
    )
    let tooManyExclusions = (0..<257).map { _ in
        ["x": 10.0, "y": 6.0, "width": 10.0, "height": 20.0]
    }
    try expect(
        TitlebarDragRegionsPayload(body: [
            "height": 42.0,
            "viewportWidth": 1280.0,
            "exclusions": tooManyExclusions,
        ]) == nil,
        "payload exceeding 256 exclusions must be rejected"
    )
    try expect(
        TitlebarDragRegionsPayload(body: [
            "height": Double.nan,
            "viewportWidth": 1280.0,
            "exclusions": [],
        ]) == nil,
        "NaN titlebar height must be rejected"
    )

    let window = NSWindow(
        contentRect: NSRect(x: 0, y: 0, width: 900, height: 600),
        styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
        backing: .buffered,
        defer: false
    )
    PanelTitlebarDragView.configureIntegratedTitlebar(for: window)
    window.layoutIfNeeded()
    try expect(window.toolbar != nil, "integrated titlebar must attach an NSToolbar")
    try expect(window.toolbarStyle == .unifiedCompact, "integrated titlebar must use unifiedCompact toolbarStyle")
    try expect(window.titlebarSeparatorStyle == .none, "integrated titlebar must hide toolbar separator")
    if let closeButton = window.standardWindowButton(.closeButton) {
        let frameInWindow = closeButton.convert(closeButton.bounds, to: nil)
        let centerY = window.frame.height - frameInWindow.midY
        try expect(centerY >= 18.0 && centerY <= 22.0, "unifiedCompact traffic lights must align vertically near 20pt center (got \(centerY))")
    }

    PanelTitlebarDragView.syncIntegratedToolbar(for: window, isFullscreen: true)
    try expect(window.toolbar == nil, "fullscreen integrated titlebar must detach NSToolbar to avoid fullscreen toolbar backdrop")

    PanelTitlebarDragView.syncIntegratedToolbar(for: window, isFullscreen: false)
    window.layoutIfNeeded()
    try expect(window.toolbar != nil, "exiting fullscreen must restore integrated NSToolbar")
    try expect(window.toolbarStyle == .unifiedCompact, "restored integrated titlebar must use unifiedCompact toolbarStyle")
    if let closeButton = window.standardWindowButton(.closeButton) {
        let frameInWindow = closeButton.convert(closeButton.bounds, to: nil)
        let centerY = window.frame.height - frameInWindow.midY
        try expect(centerY >= 18.0 && centerY <= 22.0, "restored unifiedCompact traffic lights must align near 20pt center (got \(centerY))")
    }
}

private func testNativeAppearanceConfig() throws {
    let legacy = NativeAppearanceConfig(messageBody: ["glassIntensity": 60.0])
    try expect(legacy.glassIntensity == 60.0, "legacy glassIntensity should parse")
    try expect(legacy.mode == "desktop", "legacy payload should default to desktop mode")
    try expect(legacy.blurRadius == 18.0, "legacy payload should derive blurRadius from intensity")

    let rich = NativeAppearanceConfig(messageBody: [
        "glassIntensity": 140.0,
        "mode": "desktop",
        "engine": "liquid-clear",
        "blurRadius": 99.0,
        "saturation": 3.5,
        "brightness": -0.9,
        "tintHex": " #7AA2F7 ",
        "tintAlpha": 1.8,
        "colorScheme": "light",
    ])
    try expect(rich.glassIntensity == 100.0, "intensity should clamp to 100")
    try expect(rich.engine == .liquidClear, "liquid-clear engine should parse")
    try expect(rich.blurRadius == 60.0, "blurRadius should clamp to 60")
    try expect(rich.effectiveBlurRadius == 60.0, "effectiveBlurRadius should track blurRadius directly")
    try expect(rich.saturation == 2.2, "saturation should clamp to 2.2")
    try expect(rich.brightness == -0.3, "brightness should clamp to -0.3")
    try expect(rich.tintHex == "#7aa2f7", "tintHex should normalize lowercase")
    try expect(rich.tintAlpha == 1.0, "tintAlpha should clamp to 1.0")
    try expect(rich.isLight == true, "light colorScheme should parse")

    let materialDirect = NativeAppearanceConfig(messageBody: [
        "mode": "desktop",
        "engine": "material",
        "blurRadius": 28.0,
        "glassIntensity": 25.0,
    ])
    try expect(materialDirect.effectiveBlurRadius == 28.0, "material blurRadius must not be multiplied by glassIntensity")

    let invalid = NativeAppearanceConfig(messageBody: [
        "mode": "evil",
        "engine": "unknown",
        "tintHex": "not-a-hex",
        "blurRadius": Double.nan,
    ], fallback: rich)
    try expect(invalid.mode == rich.mode, "invalid mode should keep fallback")
    try expect(invalid.engine == rich.engine, "invalid engine should keep fallback")
    try expect(invalid.tintHex == nil, "invalid tintHex should reject safely")
    try expect(invalid.blurRadius == rich.blurRadius, "NaN blurRadius should keep fallback")
}

private func testNativeBrowserLauncher() throws {
    let directory = FileManager.default.temporaryDirectory
        .appendingPathComponent("anymux-browser-test-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }

    // 1. HTML staging + path traversal sanitization
    let htmlBody: [String: Any] = [
        "html": "<!doctype html><h1>Hello</h1>",
        "filename": "../../evil/report.html",
    ]
    let stagedHTML = NativeBrowserLauncher.stagePreviewFile(body: htmlBody, directory: directory)
    try expect(stagedHTML != nil, "HTML preview file should stage")
    try expect(stagedHTML!.deletingLastPathComponent().path == directory.path, "staged file must stay in preview directory")
    try expect(stagedHTML!.lastPathComponent.hasSuffix("-report.html"), "sanitized filename should retain safe basename")
    let htmlContent = try String(contentsOf: stagedHTML!, encoding: .utf8)
    try expect(htmlContent == "<!doctype html><h1>Hello</h1>", "HTML bytes must match")

    // 2. Binary base64 staging for allowed extensions (PDF/PNG)
    let pdfData = Data("%PDF-1.7".utf8)
    let stagedPDF = NativeBrowserLauncher.stagePreviewFile(body: [
        "dataBase64": pdfData.base64EncodedString(),
        "filename": "../sub\\doc.pdf",
    ], directory: directory)
    try expect(stagedPDF != nil && stagedPDF!.lastPathComponent.hasSuffix("-doc.pdf"), "PDF preview should stage safely")
    let readPDF = try Data(contentsOf: stagedPDF!)
    try expect(readPDF == pdfData, "PDF bytes must match")

    // 3. Reject dangerous extensions and path-only payloads
    for badName in ["run.command", "script.sh", "payload.app", "noext"] {
        let rejected = NativeBrowserLauncher.stagePreviewFile(body: [
            "dataBase64": Data("echo hi".utf8).base64EncodedString(),
            "filename": badName,
        ], directory: directory)
        try expect(rejected == nil, "dangerous or extensionless binary filename must be rejected: \(badName)")
    }
    let pathOnly = NativeBrowserLauncher.stagePreviewFile(body: ["path": "/etc/passwd"], directory: directory)
    try expect(pathOnly == nil, "arbitrary filesystem path payload must be rejected")

    // 4. Reject oversized payloads
    let oversizedHTML = String(repeating: "x", count: NativeBrowserLauncher.maximumHTMLBytes + 1)
    try expect(
        NativeBrowserLauncher.stagePreviewFile(body: ["html": oversizedHTML], directory: directory) == nil,
        "oversized HTML payload must be rejected"
    )

    // 5. Prune stale files by age and count
    let oldFile = directory.appendingPathComponent("stale.html")
    try Data("old".utf8).write(to: oldFile)
    try FileManager.default.setAttributes([.modificationDate: Date().addingTimeInterval(-90_000)], ofItemAtPath: oldFile.path)
    NativeBrowserLauncher.pruneStaleFiles(in: directory, now: Date(), maxFiles: 2, maxAge: 86_400)
    try expect(!FileManager.default.fileExists(atPath: oldFile.path), "expired preview file should be pruned")

    for i in 0..<4 {
        let url = directory.appendingPathComponent("item-\(i).html")
        try Data("x".utf8).write(to: url)
        try FileManager.default.setAttributes([.modificationDate: Date().addingTimeInterval(TimeInterval(i))], ofItemAtPath: url.path)
    }
    NativeBrowserLauncher.pruneStaleFiles(in: directory, now: Date().addingTimeInterval(10), maxFiles: 2, maxAge: 86_400)
    let remaining = try FileManager.default.contentsOfDirectory(atPath: directory.path)
    try expect(remaining.count == 2, "only maxFiles newest previews should remain")

    // 6. HTTP/HTTPS URL validation
    let base = URL(string: "https://127.0.0.1:7681/")!
    try expect(NativeBrowserLauncher.validatedHTTPURL(from: "/api/files/raw?path=%2Ftmp%2Fa.mp4", relativeTo: base)?.scheme == "https", "relative HTTPS URL should validate")
    try expect(NativeBrowserLauncher.validatedHTTPURL(from: "file:///etc/passwd", relativeTo: base) == nil, "file:// URL must be rejected")
    try expect(NativeBrowserLauncher.validatedHTTPURL(from: "javascript:alert(1)", relativeTo: base) == nil, "javascript: URL must be rejected")
}

@MainActor
private final class FullscreenProbeWindow: NSWindow {
    var simulatedFullScreen = false
    var simulatedSheet = false
    var cancelOperationCount = 0

    override var styleMask: NSWindow.StyleMask {
        get { simulatedFullScreen ? super.styleMask.union(.fullScreen) : super.styleMask }
        set { super.styleMask = newValue }
    }

    override var isSheet: Bool { simulatedSheet }

    override func cancelOperation(_ sender: Any?) {
        cancelOperationCount += 1
    }
}

@MainActor
private final class GuardedResponderView: NSView {
    override var acceptsFirstResponder: Bool { true }
    private(set) var cancelOperationCount = 0

    override func keyDown(with event: NSEvent) {
        // The test view must interpret the key binding to exercise the responder action.
        interpretKeyEvents([event])
    }

    override func cancelOperation(_ sender: Any?) {
        cancelOperationCount += 1
        if FullscreenEscapeGuard.shouldBlockCancelOperation(in: window) {
            return
        }
        nextResponder?.tryToPerform(#selector(NSResponder.cancelOperation(_:)), with: sender)
    }
}

@MainActor
private final class GuardedWebView: WKWebView {
    override func cancelOperation(_ sender: Any?) {
        if FullscreenEscapeGuard.shouldBlockCancelOperation(in: window) {
            return
        }
        nextResponder?.tryToPerform(#selector(NSResponder.cancelOperation(_:)), with: sender)
    }
}

@MainActor
private func testFullscreenEscapeGuard() throws {
    let _ = NSApplication.shared
    let window = FullscreenProbeWindow(
        contentRect: NSRect(x: 0, y: 0, width: 640, height: 480),
        styleMask: [.titled, .closable, .resizable],
        backing: .buffered,
        defer: false
    )

    func keyEvent(
        keyCode: UInt16,
        characters: String,
        modifiers: NSEvent.ModifierFlags = []
    ) -> NSEvent {
        NSEvent.keyEvent(
            with: .keyDown,
            location: .zero,
            modifierFlags: modifiers,
            timestamp: 0,
            windowNumber: window.windowNumber,
            context: nil,
            characters: characters,
            charactersIgnoringModifiers: characters,
            isARepeat: false,
            keyCode: keyCode
        )!
    }

    // 1. shouldBlockCancelOperation(in:)
    try expect(!FullscreenEscapeGuard.shouldBlockCancelOperation(in: nil), "nil window must not block cancelOperation")
    window.simulatedFullScreen = false
    window.simulatedSheet = false
    try expect(!FullscreenEscapeGuard.shouldBlockCancelOperation(in: window), "non-fullscreen window must not block cancelOperation")
    window.simulatedFullScreen = true
    try expect(FullscreenEscapeGuard.shouldBlockCancelOperation(in: window), "fullscreen non-sheet window must block cancelOperation")
    window.simulatedSheet = true
    try expect(!FullscreenEscapeGuard.shouldBlockCancelOperation(in: window), "sheet window must not block cancelOperation")
    window.simulatedSheet = false

    // 2. isCancelKey(_:)
    let esc = keyEvent(keyCode: 53, characters: "\u{1b}")
    let shiftEsc = keyEvent(keyCode: 53, characters: "\u{1b}", modifiers: [.shift])
    let optionEsc = keyEvent(keyCode: 53, characters: "\u{1b}", modifiers: [.option])
    let cmdDot = keyEvent(keyCode: 47, characters: ".", modifiers: [.command])
    let letterA = keyEvent(keyCode: 0, characters: "a")
    let ctrlCmdF = keyEvent(keyCode: 3, characters: "f", modifiers: [.control, .command])
    try expect(FullscreenEscapeGuard.isCancelKey(esc), "unmodified Esc must be recognized as cancel key")
    try expect(FullscreenEscapeGuard.isCancelKey(shiftEsc), "Shift+Esc must be recognized as cancel key")
    try expect(FullscreenEscapeGuard.isCancelKey(optionEsc), "Option+Esc must be recognized as cancel key")
    try expect(FullscreenEscapeGuard.isCancelKey(cmdDot), "Cmd+. must be recognized as cancel key")
    try expect(!FullscreenEscapeGuard.isCancelKey(letterA), "normal key must not be recognized as cancel key")
    try expect(!FullscreenEscapeGuard.isCancelKey(ctrlCmdF), "Ctrl+Cmd+F must not be recognized as cancel key")

    // 3. filterKeyDownEvent(_:) swallows bare Esc / Cmd+. in fullscreen when window or passive view is firstResponder
    let passiveContainer = NSView(frame: NSRect(x: 0, y: 0, width: 640, height: 480))
    window.contentView = passiveContainer
    window.simulatedFullScreen = true
    window.makeFirstResponder(window)
    try expect(FullscreenEscapeGuard.filterKeyDownEvent(esc) == nil, "Esc with window as firstResponder must be swallowed in fullscreen")
    try expect(FullscreenEscapeGuard.filterKeyDownEvent(cmdDot) == nil, "Cmd+. with window as firstResponder must be swallowed in fullscreen")

    let passiveHostingLikeView = NSView(frame: passiveContainer.bounds)
    passiveContainer.addSubview(passiveHostingLikeView)
    window.makeFirstResponder(passiveHostingLikeView)
    try expect(FullscreenEscapeGuard.filterKeyDownEvent(esc) == nil, "Esc with passive view as firstResponder must be swallowed in fullscreen")

    // 4. filterKeyDownEvent(_:) passes through in safe scenarios
    window.simulatedFullScreen = false
    window.makeFirstResponder(window)
    try expect(FullscreenEscapeGuard.filterKeyDownEvent(esc) != nil, "Esc must pass through when not fullscreen")

    window.simulatedFullScreen = true
    window.simulatedSheet = true
    try expect(FullscreenEscapeGuard.filterKeyDownEvent(esc) != nil, "Esc must pass through inside sheet")
    window.simulatedSheet = false

    try expect(FullscreenEscapeGuard.filterKeyDownEvent(ctrlCmdF) != nil, "Ctrl+Cmd+F must pass through in fullscreen")

    let webView = GuardedWebView(frame: passiveContainer.bounds)
    let webSubview = NSView(frame: webView.bounds)
    webView.addSubview(webSubview)
    passiveContainer.addSubview(webView)
    window.makeFirstResponder(webView)
    try expect(FullscreenEscapeGuard.filterKeyDownEvent(esc) != nil, "Esc must reach WKWebView for JS/xterm handling")
    window.makeFirstResponder(webSubview)
    try expect(FullscreenEscapeGuard.filterKeyDownEvent(esc) != nil, "Esc must reach WKWebView descendant view for JS/xterm handling")

    let guardedView = GuardedResponderView(frame: passiveContainer.bounds)
    passiveContainer.addSubview(guardedView)
    window.makeFirstResponder(guardedView)
    try expect(FullscreenEscapeGuard.filterKeyDownEvent(esc) != nil, "Esc must reach view implementing cancelOperation(_:)")

    let textView = NSTextView(frame: NSRect(x: 0, y: 0, width: 200, height: 24))
    passiveContainer.addSubview(textView)
    window.makeFirstResponder(textView)
    textView.setMarkedText(
        "ni",
        selectedRange: NSRange(location: 2, length: 0),
        replacementRange: NSRange(location: NSNotFound, length: 0)
    )
    try expect(textView.hasMarkedText(), "NSTextView should report marked text during IME test")
    try expect(FullscreenEscapeGuard.filterKeyDownEvent(esc) != nil, "Esc must pass through to NSTextInputClient during IME composition")

    // 5. Responder-chain end-to-end check on GuardedResponderView
    window.makeFirstResponder(guardedView)
    window.cancelOperationCount = 0
    window.simulatedFullScreen = true
    window.sendEvent(esc)
    try expect(guardedView.cancelOperationCount == 1, "Esc must invoke GuardedResponderView.cancelOperation in fullscreen")
    try expect(window.cancelOperationCount == 0, "GuardedResponderView must block cancelOperation from reaching fullscreen window")

    window.simulatedFullScreen = false
    window.sendEvent(esc)
    try expect(window.cancelOperationCount == 1, "GuardedResponderView must forward cancelOperation when not fullscreen")

    // 6. GuardedWebView cancelOperation(_:) fallback behavior
    window.makeFirstResponder(webView)
    window.cancelOperationCount = 0
    window.simulatedFullScreen = true
    _ = webView.tryToPerform(#selector(NSResponder.cancelOperation(_:)), with: nil)
    try expect(window.cancelOperationCount == 0, "GuardedWebView must block unhandled cancelOperation from exiting fullscreen")

    window.simulatedFullScreen = false
    _ = webView.tryToPerform(#selector(NSResponder.cancelOperation(_:)), with: nil)
    try expect(window.cancelOperationCount == 1, "GuardedWebView must forward cancelOperation when not fullscreen")
}

private func testNativeActivityResolver() throws {
    let active = NativeActivityResolver.resolve(
        isVisible: true, isMiniaturized: false, isOccluded: false,
        isAppActive: true, isKeyWindow: true, isScreenSleeping: false, isSessionInactive: false
    )
    try expect(active == NativeActivitySignal(state: .active, immediate: true), "visible active key window must be active")

    let unfocused = NativeActivityResolver.resolve(
        isVisible: true, isMiniaturized: false, isOccluded: false,
        isAppActive: false, isKeyWindow: false, isScreenSleeping: false, isSessionInactive: false
    )
    try expect(unfocused == NativeActivitySignal(state: .passive, immediate: false), "visible unfocused window must be passive")

    let nonKey = NativeActivityResolver.resolve(
        isVisible: true, isMiniaturized: false, isOccluded: false,
        isAppActive: true, isKeyWindow: false, isScreenSleeping: false, isSessionInactive: false
    )
    try expect(nonKey == NativeActivitySignal(state: .passive, immediate: false), "non-key visible window must be passive")

    let occluded = NativeActivityResolver.resolve(
        isVisible: true, isMiniaturized: false, isOccluded: true,
        isAppActive: false, isKeyWindow: false, isScreenSleeping: false, isSessionInactive: false
    )
    try expect(occluded == NativeActivitySignal(state: .hidden, immediate: false), "occluded window must be hidden (non-immediate)")

    let miniaturized = NativeActivityResolver.resolve(
        isVisible: true, isMiniaturized: true, isOccluded: true,
        isAppActive: true, isKeyWindow: false, isScreenSleeping: false, isSessionInactive: false
    )
    try expect(miniaturized == NativeActivitySignal(state: .hidden, immediate: true), "miniaturized window must be immediate hidden")

    let sleeping = NativeActivityResolver.resolve(
        isVisible: true, isMiniaturized: false, isOccluded: false,
        isAppActive: true, isKeyWindow: true, isScreenSleeping: true, isSessionInactive: false
    )
    try expect(sleeping == NativeActivitySignal(state: .hidden, immediate: true), "screen sleep must be immediate hidden")

    let locked = NativeActivityResolver.resolve(
        isVisible: true, isMiniaturized: false, isOccluded: false,
        isAppActive: true, isKeyWindow: true, isScreenSleeping: false, isSessionInactive: true
    )
    try expect(locked == NativeActivitySignal(state: .hidden, immediate: true), "locked session must be immediate hidden")

    let script = NativeActivityResolver.dispatchScript(for: unfocused)
    try expect(
        script == "document.dispatchEvent(new CustomEvent('anymux-native-activity', {detail:{state:'passive',immediate:false}}))",
        "unexpected activity dispatch script: \(script)"
    )
}

do {
    try testEndpointResolution()
    try testServiceStateParsing()
    try MainActor.assumeIsolated {
        try testTitlebarDragHitTesting()
        try testFullscreenEscapeGuard()
    }
    try testNativeAppearanceConfig()
    try testNativeBrowserLauncher()
    try testNativeActivityResolver()
    print("macOS shell self-tests passed: endpoint, TLS pin, loopback policy, service state, native titlebar hit-testing, fullscreen escape guard, appearance config, native browser launcher, native activity resolver")
} catch {
    fputs("macOS shell self-test failed: \(error)\n", stderr)
    exit(1)
}
