import AppKit
import SwiftTerm
import UniformTypeIdentifiers

@MainActor
protocol NativeTerminalSurfaceProtocol: AnyObject {
    var nativeView: NSView { get }
    var cellSize: CGSize { get }
    func applyGrid(_ grid: NativeTerminalGrid)
    func render(_ event: NativeTerminalWire.Event)
    func pasteText(_ text: String, forceBracketedPaste: Bool)
}

/// Lightweight layer-backed snapshot view that keeps CGImage upright inside flipped AppKit hierarchies.
@MainActor
final class NativeTerminalSnapshotView: NSView {
    var cgImage: CGImage? {
        didSet {
            wantsLayer = true
            needsDisplay = true
            applyLayerContents()
        }
    }

    var backingScale: CGFloat = 2 {
        didSet { applyLayerContents() }
    }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layerContentsRedrawPolicy = .onSetNeedsDisplay
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override var wantsUpdateLayer: Bool { true }

    override func updateLayer() {
        applyLayerContents()
    }

    private func applyLayerContents() {
        guard let layer else { return }
        layer.contents = cgImage
        layer.contentsScale = max(1, backingScale)
        layer.contentsGravity = .resize
    }
}

/// A clipped AppKit surface sits above its WebKit placeholder. Tmux still owns
/// the terminal grid, so resizing the placeholder never reflows the VT buffer.
@MainActor
final class NativeTerminalViewport: NSView {
    private final class FlippedClipView: NSView {
        override var isFlipped: Bool { true }
    }

    let surface = NativeTerminalSurface(frame: .zero)
    private let contentClipView = FlippedClipView()
    private let clipping = CAShapeLayer()
    private var snapshotView: NativeTerminalSnapshotView?
    private var snapshotLayer: CALayer? { snapshotView?.layer }
    var isSnapshotFrozen: Bool { snapshotLayer != nil }
    private var lastVisibleAreas: [CGRect]?
    private var lastMaskBounds: CGRect = .zero
    private var hitAreas: [CGRect] = []
    private var hitTestingEnabled = true
    override var isFlipped: Bool { true }

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layer?.masksToBounds = true
        contentClipView.wantsLayer = true
        contentClipView.layer?.masksToBounds = true
        contentClipView.autoresizingMask = []
        contentClipView.frame = bounds
        addSubview(contentClipView)
        contentClipView.addSubview(surface.nativeView)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    private func snapshotFrame() -> CGRect {
        let size = surface.nativeView.frame.size
        return CGRect(origin: .zero, size: size.width > 0 && size.height > 0 ? size : bounds.size)
    }

    override func layout() {
        super.layout()
        if let areas = lastVisibleAreas, areas.count == 1 {
            let rect = areas[0]
            contentClipView.frame = rect
            contentClipView.bounds = CGRect(origin: rect.origin, size: rect.size)
        } else {
            contentClipView.frame = bounds
            contentClipView.bounds = bounds
        }
        snapshotView?.frame = snapshotFrame()
    }

    func setFrozenSnapshot(_ image: CGImage?, backingScale: CGFloat) {
        if let image {
            let view = snapshotView ?? {
                let created = NativeTerminalSnapshotView(frame: snapshotFrame())
                contentClipView.addSubview(created, positioned: .above, relativeTo: surface.nativeView)
                snapshotView = created
                return created
            }()
            view.frame = snapshotFrame()
            view.backingScale = backingScale
            view.cgImage = image
            surface.nativeView.isHidden = true
            surface.metalPresentsWithTransaction = true
        } else {
            snapshotView?.removeFromSuperview()
            snapshotView = nil
            surface.nativeView.isHidden = false
            surface.metalPresentsWithTransaction = false
        }
    }

    func setVisibleAreas(_ areas: [CGRect]) {
        if lastVisibleAreas == areas && lastMaskBounds == bounds { return }
        lastVisibleAreas = areas
        lastMaskBounds = bounds
        hitAreas = areas
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        if areas.isEmpty {
            layer?.mask = nil
            contentClipView.frame = bounds
            contentClipView.bounds = bounds
        } else if areas.count == 1 {
            layer?.mask = nil
            let rect = areas[0]
            contentClipView.frame = rect
            contentClipView.bounds = CGRect(origin: rect.origin, size: rect.size)
        } else {
            contentClipView.frame = bounds
            contentClipView.bounds = bounds
            let path = CGMutablePath()
            for rect in areas { path.addRect(rect) }
            clipping.frame = bounds
            clipping.isGeometryFlipped = layer?.isGeometryFlipped ?? false
            clipping.path = path
            layer?.mask = clipping
        }
        CATransaction.commit()
        isHidden = areas.isEmpty
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        guard hitTestingEnabled, !isHidden, window?.attachedSheet == nil else { return nil }
        let local = convert(point, from: superview)
        guard hitAreas.contains(where: { $0.contains(local) }) else { return nil }
        return super.hitTest(point)
    }

    func setHitTestingEnabled(_ enabled: Bool) { hitTestingEnabled = enabled }
}

@MainActor
final class NativeTerminalSurface: TerminalView, @preconcurrency TerminalViewDelegate, NativeTerminalSurfaceProtocol {
    enum Interaction {
        case focus
        case menu(NSPoint, String?)
        case link(String)
        case linkAt(String, Int)
        case shortcut(String, shift: Bool, alt: Bool)
        case upload([[String: String]], String)
        case scroll(position: Double, alternate: Bool)
        case feedback(String)
    }

    var onInteraction: ((Interaction) -> Void)?
    var onInput: ((Data) -> Bool)?
    var inputAllowed = false {
        didSet { if inputAllowed && !oldValue { notifyColorModeIfNeeded() } }
    }

    private(set) var hasRenderedSnapshot = false
    private var replayingSnapshot = false
    private var feedingTerminal = false
    private var styleKey = Data()
    private var lastAppearanceRevision: Int?
    private var theme: [String: Any] = [:]
    private var cursorStyle: CursorStyle = .steadyBlock
    private var colorMode = Mode2031()
    private var lastReportedScheme: String?
    private var allowUpload = true
    private var snapshotHistoryLines = 0
    private var pendingScrollAnchor: (ratio: Double, cols: Int, historyLines: Int)?
    private var optionSelection = false
    private var commandClick = false
    private var commandDragging = false
    private var rightMousePassThrough = false
    private static let uploadLimit = 25 * 1024 * 1024
    private static let maxPasteBytes = 1024 * 1024

    var nativeView: NSView { self }

    var cellSize: CGSize {
        let terminal = getTerminal()
        let ideal = getOptimalFrameSize().size
        let inset = subviews.contains { $0 is NSScroller && !$0.isHidden }
            ? NSScroller.scrollerWidth(for: .regular, scrollerStyle: scrollerStyle) : 0
        return CGSize(width: (ideal.width - inset) / CGFloat(terminal.cols),
                      height: ideal.height / CGFloat(terminal.rows))
    }

    func startMetal() throws {
        try setUseMetal(true)
        getTerminal().changeScrollback(10_000)
        terminalDelegate = self
        registerForDraggedTypes([.fileURL, .png, .tiff])
    }

    func applyGrid(_ grid: NativeTerminalGrid) {
        let terminal = getTerminal()
        if terminal.cols != grid.cols || terminal.rows != grid.rows {
            if terminal.cols != grid.cols, pendingScrollAnchor == nil, canScroll, scrollPosition < 0.999 {
                pendingScrollAnchor = (ratio: scrollPosition, cols: terminal.cols, historyLines: snapshotHistoryLines)
            }
            terminal.resize(cols: grid.cols, rows: grid.rows)
        }
        let ideal = getOptimalFrameSize().size
        if frame.size != ideal { setFrameSize(ideal) }
    }

    func render(_ event: NativeTerminalWire.Event) {
        switch event {
        case let .snapshot(grid, bytes):
            replayingSnapshot = true
            feedingTerminal = true
            applyGrid(grid)
            getTerminal().resetToInitialState()
            getTerminal().setCursorStyle(cursorStyle)
            colorMode = Mode2031()
            lastReportedScheme = nil
            colorMode.consume(bytes)
            feed(byteArray: Array(bytes)[...])
            replayingSnapshot = false
            feedingTerminal = false
            hasRenderedSnapshot = true
            notifyColorModeIfNeeded()
        case let .output(bytes):
            colorMode.consume(bytes)
            feedingTerminal = true
            feed(byteArray: Array(bytes)[...])
            feedingTerminal = false
            notifyColorModeIfNeeded()
        }
    }

    func replaceSnapshot(_ event: NativeTerminalWire.Event, historyLines: Int) {
        let anchor = pendingScrollAnchor ?? (canScroll && scrollPosition < 0.999
            ? (ratio: scrollPosition, cols: getTerminal().cols, historyLines: snapshotHistoryLines) : nil)
        snapshotHistoryLines = historyLines
        render(event)
        hasRenderedSnapshot = true
        let nextCols = getTerminal().cols
        if let anchor, canScroll {
            feedingTerminal = true
            if anchor.cols == nextCols, anchor.historyLines > 0, historyLines > 0 {
                let keepOffset = Int(((1 - anchor.ratio) * Double(anchor.historyLines)).rounded())
                if keepOffset <= historyLines {
                    scrollTo(row: max(0, historyLines - keepOffset))
                } else {
                    scroll(toPosition: anchor.ratio)
                }
            } else {
                scroll(toPosition: anchor.ratio)
            }
            feedingTerminal = false
            if anchor.cols == nextCols {
                pendingScrollAnchor = nil
            }
        } else if let pending = pendingScrollAnchor, pending.cols == nextCols {
            pendingScrollAnchor = nil
        }
    }

    func applyAppearance(theme: [String: Any], typography: [String: Any], revision: Int? = nil) {
        if let revision, revision == lastAppearanceRevision, !styleKey.isEmpty {
            return
        }
        let key = try? JSONSerialization.data(withJSONObject: [theme, typography], options: .sortedKeys)
        guard let key else { return }
        if key == styleKey {
            lastAppearanceRevision = revision
            return
        }
        styleKey = key
        lastAppearanceRevision = revision
        self.theme = theme
        allowUpload = theme["allowUpload"] as? Bool ?? true

        let terminal = getTerminal()
        let grid = NativeTerminalGrid(cols: terminal.cols, rows: terminal.rows)
        let size = CGFloat(max(8, min(40, NativeAppearanceConfig.doubleValue(typography["fontSize"]) ?? 14)))
        let font = Self.resolveFont(familyList: typography["fontFamily"] as? String, size: size)
        let spacing = CGFloat(max(0.8, min(2, NativeAppearanceConfig.doubleValue(typography["lineHeight"]) ?? 1)))
        if font != self.font || lineSpacing != spacing {
            setFrameSize(.zero)
            if font != self.font { self.font = font }
            if lineSpacing != spacing { lineSpacing = spacing }
            applyGrid(grid)
        }

        let blink = typography["cursorBlink"] as? Bool ?? true
        switch typography["cursorStyle"] as? String {
        case "bar": cursorStyle = blink ? .blinkBar : .steadyBar
        case "underline": cursorStyle = blink ? .blinkUnderline : .steadyUnderline
        default: cursorStyle = blink ? .blinkBlock : .steadyBlock
        }
        terminal.setCursorStyle(cursorStyle)

        let alpha = theme["allowTransparency"] as? Bool == true
            ? CGFloat(max(0, min(1, NativeAppearanceConfig.doubleValue(theme["backgroundOpacity"]) ?? 0))) : 1
        if let background = Self.parseColor(theme["background"]) { nativeBackgroundColor = background }
        backgroundOpacity = alpha
        if let foreground = Self.parseColor(theme["foreground"]) { nativeForegroundColor = contrast(foreground) }
        if let cursor = Self.parseColor(theme["cursor"]) { caretColor = cursor }
        if let cursorAccent = Self.parseColor(theme["cursorAccent"]) { caretTextColor = cursorAccent }
        if let selection = Self.parseColor(theme["selectionBackground"]) { selectedTextBackgroundColor = selection }
        if let selection = Self.parseColor(theme["selectionForeground"]) { selectedTextForegroundColor = selection }
        var palette: [SwiftTerm.Color] = []
        for name in ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white",
                     "brightBlack", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "brightWhite"] {
            guard let color = Self.parseColor(theme[name]) else { break }
            let rgb = contrast(color)
            palette.append(SwiftTerm.Color(red: UInt16(rgb.redComponent * 65535),
                                           green: UInt16(rgb.greenComponent * 65535),
                                           blue: UInt16(rgb.blueComponent * 65535)))
        }
        if palette.count == 16 { installColors(palette) }
        notifyColorModeIfNeeded()
    }

    private static let genericCSSFamilies: Set<String> = [
        "monospace", "ui-monospace", "system-ui", "sans-serif", "serif",
        "-apple-system", "blinkmacsystemfont",
    ]

    private static var resolvedFontCache: [String: NSFont] = [:]

    static func resolveFont(familyList: String?, size: CGFloat) -> NSFont {
        let cacheKey = "\(familyList ?? "")|\(size)"
        if let cached = resolvedFontCache[cacheKey] {
            return cached
        }
        let names = (familyList ?? "").split(separator: ",")
            .map { $0.trimmingCharacters(in: .init(charactersIn: " \"'")) }
            .filter { !$0.isEmpty }
        var resolved: NSFont?
        for name in names {
            if genericCSSFamilies.contains(name.lowercased()) { continue }
            let descriptor = NSFontDescriptor(fontAttributes: [.family: name])
            let matches = descriptor.matchingFontDescriptors(withMandatoryKeys: [.family])
            if let preferred = matches.first(where: { candidate in
                let symbolic = candidate.symbolicTraits
                if symbolic.contains(.italic) || symbolic.contains(.bold) { return false }
                let traits = candidate.object(forKey: .traits) as? [NSFontDescriptor.TraitKey: Any]
                let weight = (traits?[.weight] as? NSNumber)?.doubleValue ?? 0
                return abs(weight) < 0.15
            }) ?? matches.first,
               let font = NSFont(descriptor: preferred, size: size) {
                resolved = font
                break
            }
            if let font = NSFont(name: name, size: size) {
                resolved = font
                break
            }
        }
        let font = resolved ?? NSFont.monospacedSystemFont(ofSize: size, weight: .regular)
        if resolvedFontCache.count >= 64 {
            resolvedFontCache.removeAll(keepingCapacity: true)
        }
        resolvedFontCache[cacheKey] = font
        return font
    }

    private static func parseColor(_ value: Any?) -> NSColor? {
        guard let raw = value as? String else { return nil }
        if let hex = NativeAppearanceConfig.normalizeHex(raw), let rgb = UInt32(hex.dropFirst(), radix: 16) {
            return NSColor(srgbRed: CGFloat((rgb >> 16) & 255) / 255, green: CGFloat((rgb >> 8) & 255) / 255,
                           blue: CGFloat(rgb & 255) / 255, alpha: 1)
        }
        guard raw.hasPrefix("rgb"), let start = raw.firstIndex(of: "("), let end = raw.lastIndex(of: ")"),
              start < end else { return nil }
        let values = raw[raw.index(after: start)..<end].split(separator: ",").compactMap {
            Double($0.trimmingCharacters(in: .whitespaces))
        }
        guard values.count >= 3, values.prefix(3).allSatisfy({ (0...255).contains($0) }) else { return nil }
        return NSColor(srgbRed: values[0] / 255, green: values[1] / 255, blue: values[2] / 255,
                       alpha: values.count == 4 ? min(1, max(0, values[3])) : 1)
    }

    private func contrast(_ color: NSColor) -> NSColor {
        let minimum = CGFloat(max(1, min(21, NativeAppearanceConfig.doubleValue(theme["minimumContrastRatio"]) ?? 1)))
        guard minimum > 1, let background = nativeBackgroundColor.usingColorSpace(.sRGB) else { return color }
        func luminance(_ value: NSColor) -> CGFloat {
            func channel(_ x: CGFloat) -> CGFloat { x <= 0.04045 ? x / 12.92 : pow((x + 0.055) / 1.055, 2.4) }
            return channel(value.redComponent) * 0.2126 + channel(value.greenComponent) * 0.7152 + channel(value.blueComponent) * 0.0722
        }
        let reference = luminance(background) + 0.05
        func sufficient(_ value: NSColor) -> Bool {
            let sample = luminance(value) + 0.05
            return max(reference, sample) / min(reference, sample) >= minimum
        }
        if sufficient(color) { return color }
        let value: CGFloat = reference > sqrt(0.05 * 1.05) ? 0 : 1
        let destination = NSColor(srgbRed: value, green: value, blue: value, alpha: color.alphaComponent)
        var lower: CGFloat = 0
        var upper: CGFloat = 1
        for _ in 0..<8 {
            let mid = (lower + upper) / 2
            if sufficient(color.blended(withFraction: mid, of: destination) ?? destination) { upper = mid } else { lower = mid }
        }
        return color.blended(withFraction: upper, of: destination)?.usingColorSpace(.sRGB) ?? destination
    }

    private func notifyColorModeIfNeeded() {
        guard colorMode.subscribed else { lastReportedScheme = nil; return }
        let scheme = theme["colorScheme"] as? String == "light" ? "2" : "1"
        guard inputAllowed, scheme != lastReportedScheme else { return }
        if onInput?(Data("\u{1b}[?997;\(scheme)n".utf8)) == true { lastReportedScheme = scheme }
    }

    func focus() {
        if window?.firstResponder !== self, window?.makeFirstResponder(self) == true {
            onInteraction?(.focus)
        }
    }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func cancelOperation(_ sender: Any?) {
        if FullscreenEscapeGuard.shouldBlockCancelOperation(in: window) { return }
        super.cancelOperation(sender)
    }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        let modifiers = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        let shift = modifiers.contains(.shift)
        let alt = modifiers.contains(.option)
        if let key = event.charactersIgnoringModifiers?.lowercased() {
            if modifiers.contains(.command) && modifiers.subtracting([.command, .capsLock]).isEmpty && key == "f" {
                showTerminalFind()
                return true
            }
            if (modifiers.contains(.command) && modifiers.subtracting([.command, .shift, .capsLock]).isEmpty
                    && (["k", "l"].contains(key) || (key == "\\" && !shift) || (key == "o" && shift)))
                || (alt && shift && modifiers.subtracting([.option, .shift, .capsLock]).isEmpty && key == "p") {
                onInteraction?(.shortcut(key, shift: shift, alt: alt))
                return true
            }
        }
        return super.performKeyEquivalent(with: event)
    }

    override func mouseDown(with event: NSEvent) {
        focus()
        if event.modifierFlags.contains(.control) {
            rightMouseDown(with: event)
            return
        }
        optionSelection = event.modifierFlags.contains(.option)
        commandClick = !optionSelection && event.modifierFlags.contains(.command)
        commandDragging = false
        allowMouseReporting = !optionSelection && !commandClick
        if commandClick { return }
        super.mouseDown(with: event)
    }

    override func mouseDragged(with event: NSEvent) {
        if commandClick {
            commandDragging = true
            return
        }
        super.mouseDragged(with: event)
    }

    override func mouseUp(with event: NSEvent) {
        let wasCommandClick = commandClick
        let wasCommandDragging = commandDragging
        let wasOptionSelection = optionSelection
        defer {
            optionSelection = false
            commandClick = false
            commandDragging = false
            allowMouseReporting = true
        }
        if wasCommandClick {
            if !wasCommandDragging, let (col, row) = cell(at: event) {
                activateLink(col: col, row: row)
            }
            return
        }
        super.mouseUp(with: event)
        if wasOptionSelection, let text = getSelection(), !text.isEmpty { copyText(text) }
    }

    override func rightMouseDown(with event: NSEvent) {
        focus()
        rightMousePassThrough = event.modifierFlags.contains(.shift)
        if rightMousePassThrough {
            reportRightClick(event, release: false)
            return
        }
        onInteraction?(.menu(event.locationInWindow, getSelection()))
    }

    override func rightMouseUp(with event: NSEvent) {
        if rightMousePassThrough { reportRightClick(event, release: true) }
        rightMousePassThrough = false
    }

    private func cell(at event: NSEvent) -> (Int, Int)? {
        let point = convert(event.locationInWindow, from: nil)
        let size = cellSize
        guard bounds.contains(point), size.width > 0, size.height > 0 else { return nil }
        let terminal = getTerminal()
        let col = Int(point.x / size.width)
        let row = min(terminal.rows - 1, Int((bounds.height - point.y) / size.height))
        guard col < terminal.cols, row >= 0 else { return nil }
        return (col, row)
    }

    private func reportRightClick(_ event: NSEvent, release: Bool) {
        guard inputAllowed, let (col, row) = cell(at: event) else { return }
        let terminal = getTerminal()
        guard terminal.mouseMode != .off, !release || terminal.mouseMode != .x10 else { return }
        let flags = terminal.encodeButton(button: 2, release: release, shift: true,
                                          meta: event.modifierFlags.contains(.option), control: false)
        let point = convert(event.locationInWindow, from: nil)
        terminal.sendEvent(buttonFlags: flags, x: col, y: row,
                           pixelX: Int(point.x) + 1, pixelY: Int(bounds.height - point.y) + 1)
    }

    private func activateLink(col: Int, row: Int) {
        let terminal = getTerminal()
        if let link = terminal.link(at: .screen(Position(col: col, row: row)), mode: .explicitAndImplicit) {
            onInteraction?(.link(link))
            return
        }
        var text = ""
        var index = 0
        for cell in 0..<terminal.cols {
            guard let data = terminal.getCharData(col: cell, row: row), data.width > 0 else { continue }
            if cell <= col { index = text.utf16.count }
            let char = terminal.getCharacter(col: cell, row: row) ?? " "
            text.append(char == "\0" ? " " : char)
        }
        onInteraction?(.linkAt(text, index))
    }

    enum PasteDecision: Equatable {
        case uploadFiles([URL])
        case uploadImageData
        case pasteText
    }

    static func decidePaste(
        text: String,
        files: [URL],
        hasImageData: Bool,
        html: String? = nil,
        allowUpload: Bool
    ) -> PasteDecision {
        guard allowUpload else { return .pasteText }
        let lines = text.split(whereSeparator: \.isNewline)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }

        if !files.isEmpty {
            guard files.allSatisfy({ isImageFileURL($0) }) else {
                // Non-image files from Finder still place a file-icon TIFF on NSPasteboard.
                // Never upload that icon as an image.
                return .pasteText
            }
            let matchesFiles = lines.isEmpty || lines.allSatisfy { line in
                matchesPastedFile(line, files: files)
            }
            return matchesFiles ? .uploadFiles(files) : .pasteText
        }

        guard hasImageData else { return .pasteText }
        if lines.isEmpty { return .uploadImageData }
        if lines.count == 1, isSingleImageURL(lines[0], html: html) {
            return .uploadImageData
        }
        return .pasteText
    }

    private static func isImageFileURL(_ url: URL) -> Bool {
        let ext = url.pathExtension
        guard !ext.isEmpty else { return false }
        return UTType(filenameExtension: ext)?.conforms(to: .image) == true
    }

    private static func matchesPastedFile(_ line: String, files: [URL]) -> Bool {
        let unquoted = line.trimmingCharacters(in: CharacterSet(charactersIn: "\"'"))
        guard !unquoted.isEmpty else { return false }
        let stripped = unquoted.hasPrefix("file://")
            ? String(unquoted.dropFirst("file://".count))
            : unquoted
        let decoded = stripped.removingPercentEncoding ?? stripped
        let candidateName = URL(fileURLWithPath: decoded).lastPathComponent
        return files.contains { file in
            let standardizedPath = file.standardizedFileURL.path
            return file.lastPathComponent == unquoted
                || file.lastPathComponent == candidateName
                || file.path == unquoted
                || file.path == decoded
                || standardizedPath == decoded
                || file.absoluteString == unquoted
        }
    }

    private static func isSingleImageURL(_ line: String, html: String?) -> Bool {
        guard !line.isEmpty, !line.contains(where: \.isWhitespace),
              let url = URL(string: line),
              let scheme = url.scheme?.lowercased() else { return false }
        if scheme == "file" {
            return isImageFileURL(url)
        }
        guard scheme == "http" || scheme == "https", url.host != nil else { return false }
        if let html, !html.isEmpty {
            if htmlContainsImageSource(html, matching: line) { return true }
            let lowerHTML = html.lowercased()
            return lowerHTML.contains("<img") && isImageFileURL(url)
        }
        return isImageFileURL(url)
    }

    private static func htmlContainsImageSource(_ html: String, matching targetURL: String) -> Bool {
        let pattern = #"<img\b[^>]*\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))"#
        guard let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) else {
            return false
        }
        let range = NSRange(html.startIndex..<html.endIndex, in: html)
        for match in regex.matches(in: html, options: [], range: range) {
            for group in 1...3 {
                let capture = match.range(at: group)
                guard capture.location != NSNotFound, let swiftRange = Range(capture, in: html) else { continue }
                let decoded = String(html[swiftRange])
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                    .replacingOccurrences(of: "&amp;", with: "&")
                    .replacingOccurrences(of: "&#38;", with: "&")
                    .replacingOccurrences(of: "&#x26;", with: "&")
                    .replacingOccurrences(of: "&#X26;", with: "&")
                if decoded == targetURL { return true }
            }
        }
        return false
    }

    override func paste(_ sender: Any) {
        guard inputAllowed else { return }
        let board = NSPasteboard.general
        let text = board.string(forType: .string) ?? ""
        let files = pastedFileURLs(board)
        let hasImage = board.availableType(from: [.png, .tiff]) != nil
        let html = board.string(forType: .html)
        switch Self.decidePaste(text: text, files: files, hasImageData: hasImage, html: html, allowUpload: allowUpload) {
        case let .uploadFiles(imageFiles):
            loadFiles(imageFiles)
        case .uploadImageData:
            switch readImageData(board) {
            case let .ready(bytes):
                deliver([Self.filePayload("paste.png", mime: "image/png", bytes: bytes)], kind: "image")
                return
            case .tooLarge:
                NSSound.beep()
                onInteraction?(.feedback("图片超过 25 MB 上限，无法上传"))
                return
            case .unavailable:
                pasteText(text, forceBracketedPaste: false)
            }
        case .pasteText:
            pasteText(text, forceBracketedPaste: false)
        }
    }

    func pasteText(_ text: String, forceBracketedPaste: Bool) {
        guard inputAllowed, !text.isEmpty else { return }
        let normalized = text.replacingOccurrences(of: "\r\n", with: "\r")
            .replacingOccurrences(of: "\n", with: "\r")
            .replacingOccurrences(of: "\u{1b}", with: "␛")
        let payload = (forceBracketedPaste || getTerminal().bracketedPasteMode)
            ? Data(("\u{1b}[200~" + normalized + "\u{1b}[201~").utf8)
            : Data(normalized.utf8)
        guard payload.count <= Self.maxPasteBytes else {
            NSSound.beep()
            onInteraction?(.feedback("粘贴内容超过 1 MB 上限，已取消"))
            return
        }
        if onInput?(payload) != true {
            NSSound.beep()
            onInteraction?(.feedback("终端输入队列已满或未就绪，粘贴未发送"))
        }
    }

    func showTerminalFind() {
        focus()
        let command = NSMenuItem()
        command.tag = NSTextFinder.Action.showFindInterface.rawValue
        performTextFinderAction(command)
    }

    override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
        return inputAllowed && allowUpload ? .copy : []
    }

    override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        guard inputAllowed, allowUpload else { return false }
        let board = sender.draggingPasteboard
        let files = pastedFileURLs(board)
        if !files.isEmpty { loadFiles(files); return true }
        switch readImageData(board) {
        case let .ready(bytes):
            deliver([Self.filePayload("drop.png", mime: "image/png", bytes: bytes)], kind: "image")
            return true
        case .tooLarge:
            NSSound.beep()
            onInteraction?(.feedback("图片超过 25 MB 上限，无法上传"))
            return false
        case .unavailable:
            return false
        }
    }

    private func pastedFileURLs(_ board: NSPasteboard) -> [URL] {
        let values = board.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL] ?? []
        return Array(values.prefix(10))
    }

    private enum ImageDataResult {
        case ready(Data)
        case tooLarge
        case unavailable
    }

    private func readImageData(_ board: NSPasteboard) -> ImageDataResult {
        if let png = board.data(forType: .png) {
            return png.count <= Self.uploadLimit ? .ready(png) : .tooLarge
        }
        guard let tiff = board.data(forType: .tiff) else { return .unavailable }
        guard tiff.count <= Self.uploadLimit else { return .tooLarge }
        guard let png = NSBitmapImageRep(data: tiff)?.representation(using: .png, properties: [:]) else {
            return .unavailable
        }
        return png.count <= Self.uploadLimit ? .ready(png) : .tooLarge
    }

    private func loadFiles(_ files: [URL]) {
        // Keep the callback for the original pane while reading a dropped file.
        // Web's upload queue verifies the binding again before pasting.
        let callback = onInteraction
        let limit = Self.uploadLimit
        Task {
            let outcome = await Task.detached { () -> ([[String: String]], Bool) in
                var total = 0
                var skippedOversize = false
                var payload: [[String: String]] = []
                for url in files {
                    guard let info = try? url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]),
                          info.isRegularFile == true, let size = info.fileSize else { continue }
                    guard size <= limit - total else {
                        skippedOversize = true
                        continue
                    }
                    guard let bytes = try? Data(contentsOf: url) else { continue }
                    guard bytes.count <= limit - total else {
                        skippedOversize = true
                        continue
                    }
                    total += bytes.count
                    let mime = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
                    payload.append(["name": url.lastPathComponent, "mime": mime, "base64": bytes.base64EncodedString()])
                }
                return (payload, skippedOversize)
            }.value
            if !outcome.0.isEmpty {
                callback?(.upload(outcome.0, "file"))
                if outcome.1 {
                    NSSound.beep()
                    callback?(.feedback("部分文件超过 25 MB 上限，已跳过"))
                }
            } else if !files.isEmpty {
                NSSound.beep()
                callback?(.feedback(outcome.1 ? "文件超过 25 MB 上限，无法上传" : "无法读取所选文件"))
            }
        }
    }

    private static func filePayload(_ name: String, mime: String, bytes: Data) -> [String: String] {
        ["name": name, "mime": mime, "base64": bytes.base64EncodedString()]
    }

    private func deliver(_ files: [[String: String]], kind: String) {
        onInteraction?(.upload(files, kind))
    }

    func clipboardCopy(source: TerminalView, content: Data) {
        guard inputAllowed, !replayingSnapshot, content.count <= 1_048_576,
              let text = String(data: content, encoding: .utf8), !text.isEmpty else { return }
        copyText(text)
    }

    private func copyText(_ text: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
    }

    func send(source: TerminalView, data: ArraySlice<UInt8>) {
        if inputAllowed && !feedingTerminal { _ = onInput?(Data(data)) }
    }

    func requestOpenLink(source: TerminalView, link: String, params: [String: String]) {
        onInteraction?(.link(link))
    }

    func sizeChanged(source: TerminalView, newCols: Int, newRows: Int) {}
    func setTerminalTitle(source: TerminalView, title: String) {}
    func hostCurrentDirectoryUpdate(source: TerminalView, directory: String?) {}
    func scrolled(source: TerminalView, position: Double) {
        if !feedingTerminal {
            pendingScrollAnchor = nil
            onInteraction?(.scroll(position: position, alternate: getTerminal().isCurrentBufferAlternate))
        }
    }
    func rangeChanged(source: TerminalView, startY: Int, endY: Int) {}
}

private struct Mode2031 {
    private enum State { case ground, escape, csi, parameters }
    private var state = State.ground
    private var parameter = 0
    private var includesMode = false
    private(set) var subscribed = false

    mutating func consume(_ bytes: Data) {
        guard state != .ground || bytes.contains(0x1b) || bytes.contains(0x9b) else { return }
        for byte in bytes {
            if byte == 0x1b { state = .escape; continue }
            if byte == 0x9b { state = .csi; continue }
            switch state {
            case .ground: break
            case .escape: state = byte == 0x5b ? .csi : .ground
            case .csi:
                state = byte == 0x3f ? .parameters : .ground
                parameter = 0
                includesMode = false
            case .parameters:
                if (0x30...0x39).contains(byte) {
                    parameter = min(9999, parameter * 10 + Int(byte - 0x30))
                } else if byte == 0x3b {
                    includesMode = includesMode || parameter == 2031
                    parameter = 0
                } else {
                    if includesMode || parameter == 2031 {
                        if byte == 0x68 { subscribed = true }
                        if byte == 0x6c { subscribed = false }
                    }
                    state = .ground
                }
            }
        }
    }
}
