import AppKit

struct TitlebarDragRegionsPayload: Equatable, Sendable {
    struct Rect: Equatable, Sendable {
        let x: Double
        let y: Double
        let width: Double
        let height: Double
    }

    static let maximumHeight: Double = 96
    static let maximumExclusions = 256

    let height: Double
    let viewportWidth: Double
    let exclusions: [Rect]

    init?(body: [String: Any]) {
        guard let height = body["height"] as? Double,
              height.isFinite, height >= 0, height <= Self.maximumHeight,
              let viewportWidth = body["viewportWidth"] as? Double,
              viewportWidth.isFinite, viewportWidth > 0,
              let rawExclusions = body["exclusions"] as? [[String: Double]],
              rawExclusions.count <= Self.maximumExclusions else {
            return nil
        }

        var parsed: [Rect] = []
        parsed.reserveCapacity(rawExclusions.count)
        for item in rawExclusions {
            guard let x = item["x"], let y = item["y"],
                  let w = item["width"], let h = item["height"],
                  [x, y, w, h].allSatisfy({ $0.isFinite }),
                  w >= 0, h >= 0 else {
                return nil
            }
            parsed.append(Rect(x: x, y: y, width: w, height: h))
        }

        self.height = height
        self.viewportWidth = viewportWidth
        self.exclusions = parsed
    }

    func resolved(
        forViewWidth viewWidth: Double,
        leadingInset: Double = 80
    ) -> (height: Double, exclusions: [NSRect])? {
        guard viewWidth.isFinite, viewWidth > 0,
              viewportWidth.isFinite, viewportWidth > 0 else {
            return nil
        }
        let scale = viewWidth / viewportWidth
        let rects = exclusions.map {
            NSRect(
                x: $0.x * scale - leadingInset,
                y: $0.y * scale,
                width: $0.width * scale,
                height: $0.height * scale
            )
        }
        return (height: min(Self.maximumHeight, height * scale), exclusions: rects)
    }
}

@MainActor
final class PanelTitlebarDragView: NSView {
    static func configureIntegratedTitlebar(for window: NSWindow) {
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        window.isMovableByWindowBackground = true
        window.titlebarSeparatorStyle = .none
        syncIntegratedToolbar(for: window, isFullscreen: window.styleMask.contains(.fullScreen))
    }

    static func syncIntegratedToolbar(for window: NSWindow, isFullscreen: Bool) {
        if isFullscreen {
            if window.toolbar != nil {
                window.toolbar = nil
            }
            return
        }
        if window.toolbar == nil {
            let toolbar = NSToolbar(identifier: NSToolbar.Identifier("AnymuxIntegratedTitlebar"))
            toolbar.displayMode = .iconOnly
            toolbar.allowsUserCustomization = false
            toolbar.autosavesConfiguration = false
            window.toolbar = toolbar
        }
        window.toolbarStyle = .unifiedCompact
        window.titlebarSeparatorStyle = .none
    }

    enum TitlebarDoubleClickAction: Equatable, Sendable {
        case zoom
        case minimize
        case none

        nonisolated static func resolved(
            preference: String? = UserDefaults.standard.string(forKey: "AppleActionOnDoubleClick")
        ) -> Self {
            switch preference {
            case "Minimize": .minimize
            case "None": .none
            default: .zoom
            }
        }
    }

    var exclusions: [NSRect] = []
    override var isFlipped: Bool { true }
    override var mouseDownCanMoveWindow: Bool { true }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool {
        true
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        guard !isHidden, window?.styleMask.contains(.fullScreen) != true else { return nil }
        let local = convert(point, from: superview)
        guard bounds.contains(local), !exclusions.contains(where: { $0.contains(local) }) else { return nil }
        return self
    }

    override func mouseDown(with event: NSEvent) {
        guard let window, !window.styleMask.contains(.fullScreen) else { return }
        if event.clickCount == 2 {
            switch TitlebarDoubleClickAction.resolved() {
            case .zoom:
                window.zoom(nil)
            case .minimize:
                window.miniaturize(nil)
            case .none:
                break
            }
            return
        }
        window.performDrag(with: event)
    }
}
