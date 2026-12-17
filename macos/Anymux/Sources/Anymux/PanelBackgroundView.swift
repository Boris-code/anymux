import AppKit
import ImageIO
@preconcurrency import MaterialView

/// Fullscreen Spaces have no desktop behind the window for AppKit to sample.
/// Keep a local wallpaper layer below the material in a native fullscreen Space.
@MainActor
final class PanelBackgroundView: NSView {
    static var supportsLiquidGlass: Bool {
        NSClassFromString("NSGlassEffectView") != nil
    }

    nonisolated static let initialAppearance: NativeAppearanceConfig = {
        var config = NativeAppearanceConfig.default
        config.mode = "solid"
        return config
    }()

    nonisolated static func shouldSkipWallpaperDecode(
        url: URL,
        modDate: Date?,
        cachedURL: URL?,
        cachedModDate: Date?,
        hasCachedImage: Bool
    ) -> Bool {
        guard hasCachedImage, cachedURL == url, let cachedModDate, let modDate else { return false }
        return cachedModDate == modDate
    }

    let materialView = NSVisualEffectView()
    private let materialBehindView = NSMaterialView()
    private let materialWithinView = NSMaterialView()
    private let liquidGlassView: NSView?
    private let wallpaperView = NSView()
    private let workspaceNotifications = NSWorkspace.shared.notificationCenter
    private var wallpaperScreenNumber: NSNumber?
    private var wallpaperURL: URL?
    private var wallpaperModDate: Date?
    private let wallpaperQueue = DispatchQueue(label: "com.anymux.wallpaper", qos: .utility)
    private var wallpaperRequest = 0
    private var loadingWallpaperURL: URL?
    private var loadingScreenNumber: Int?
    private var appearanceConfig = PanelBackgroundView.initialAppearance

    private static func makeLiquidGlassView() -> NSView? {
        guard let cls = NSClassFromString("NSGlassEffectView") as? NSView.Type else { return nil }
        let view = cls.init(frame: .zero)
        let emptyContent = NSView(frame: .zero)
        emptyContent.wantsLayer = true
        emptyContent.layer?.backgroundColor = NSColor.clear.cgColor
        view.setValue(emptyContent, forKey: "contentView")
        return view
    }

    override init(frame frameRect: NSRect) {
        liquidGlassView = Self.makeLiquidGlassView()
        super.init(frame: frameRect)
        wantsLayer = true
        wallpaperView.wantsLayer = true
        wallpaperView.layer?.contentsGravity = .resizeAspectFill
        wallpaperView.layer?.masksToBounds = true
        wallpaperView.isHidden = true

        materialView.material = .underWindowBackground
        materialView.blendingMode = .behindWindow
        materialView.state = .active

        materialBehindView.isContentView = true
        materialBehindView.state = .active
        materialBehindView.rimOpacity = 0
        materialBehindView.scale = 0.25

        materialWithinView.isContentView = false
        materialWithinView.state = .active
        materialWithinView.rimOpacity = 0
        materialWithinView.scale = 0.25

        wallpaperView.frame = bounds
        wallpaperView.autoresizingMask = [.width, .height]
        addSubview(wallpaperView)
        updateMaterial()
    }

    required init?(coder: NSCoder) { nil }

    deinit {
        NotificationCenter.default.removeObserver(self)
        workspaceNotifications.removeObserver(self)
    }

    func applyAppearance(_ config: NativeAppearanceConfig) {
        let previousMode = appearanceConfig.mode
        appearanceConfig = config
        if config.mode == "desktop" {
            if previousMode != "desktop" || wallpaperView.layer?.contents == nil {
                updateBackground(nil)
                return
            }
        } else if previousMode == "desktop" || wallpaperView.layer?.contents != nil || loadingWallpaperURL != nil {
            clearWallpaper()
        }
        updateMaterial()
    }

    override func cancelOperation(_ sender: Any?) {
        if FullscreenEscapeGuard.shouldBlockCancelOperation(in: window) {
            return
        }
        nextResponder?.tryToPerform(#selector(NSResponder.cancelOperation(_:)), with: sender)
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        wallpaperRequest += 1
        loadingWallpaperURL = nil
        loadingScreenNumber = nil
        NotificationCenter.default.removeObserver(self)
        workspaceNotifications.removeObserver(self)
        guard let window else { return }
        for name in [NSWindow.willEnterFullScreenNotification, NSWindow.didEnterFullScreenNotification,
                     NSWindow.didExitFullScreenNotification, NSWindow.didChangeScreenNotification] {
            NotificationCenter.default.addObserver(self, selector: #selector(updateBackground(_:)), name: name, object: window)
        }
        NotificationCenter.default.addObserver(self, selector: #selector(updateBackground(_:)),
            name: NSApplication.didBecomeActiveNotification, object: nil)
        workspaceNotifications.addObserver(self, selector: #selector(updateBackground(_:)),
            name: NSWorkspace.activeSpaceDidChangeNotification, object: nil)
        workspaceNotifications.addObserver(self, selector: #selector(updateBackground(_:)),
            name: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification, object: nil)
        updateBackground(nil)
    }

    private func clearWallpaper() {
        wallpaperRequest += 1
        loadingWallpaperURL = nil
        loadingScreenNumber = nil
        wallpaperView.layer?.contents = nil
        wallpaperURL = nil
        wallpaperModDate = nil
        wallpaperScreenNumber = nil
    }

    @objc private func updateBackground(_ notification: Notification?) {
        guard appearanceConfig.mode == "desktop" else {
            if wallpaperView.layer?.contents != nil || loadingWallpaperURL != nil {
                clearWallpaper()
            }
            updateMaterial()
            return
        }
        guard let window, let screen = window.screen ?? NSScreen.main else {
            updateMaterial()
            return
        }
        // Cache the desktop image before entering its own Space. Fullscreen may
        // report no desktop image; retain the last decoded image in that case.
        let screenNumber = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber
        let screenChanged = wallpaperScreenNumber != screenNumber
        let hasCachedImage = wallpaperView.layer?.contents != nil
        if let url = NSWorkspace.shared.desktopImageURL(for: screen), url.isFileURL {
            if screenChanged || url != wallpaperURL || !hasCachedImage {
                loadWallpaper(
                    url,
                    screenNumber: screenNumber?.intValue,
                    cachedURL: nil,
                    cachedModDate: nil,
                    hasCachedImage: false
                )
            } else if notification?.name == NSApplication.didBecomeActiveNotification {
                loadWallpaper(
                    url,
                    screenNumber: screenNumber?.intValue,
                    cachedURL: wallpaperURL,
                    cachedModDate: wallpaperModDate,
                    hasCachedImage: hasCachedImage
                )
            }
        } else if screenChanged {
            clearWallpaper()
        }
        updateMaterial()
    }

    private func loadWallpaper(
        _ url: URL,
        screenNumber: Int?,
        cachedURL: URL?,
        cachedModDate: Date?,
        hasCachedImage: Bool
    ) {
        guard loadingWallpaperURL != url || loadingScreenNumber != screenNumber else { return }
        wallpaperRequest += 1
        let request = wallpaperRequest
        loadingWallpaperURL = url
        loadingScreenNumber = screenNumber
        // A desktop image can live on an unavailable volume. File access and
        // decoding must not block activation, input, or an application quit.
        wallpaperQueue.async { [weak self] in
            let modDate = (try? url.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate
            if Self.shouldSkipWallpaperDecode(
                url: url,
                modDate: modDate,
                cachedURL: cachedURL,
                cachedModDate: cachedModDate,
                hasCachedImage: hasCachedImage
            ) {
                DispatchQueue.main.async { [weak self] in
                    guard let self, self.wallpaperRequest == request else { return }
                    self.loadingWallpaperURL = nil
                    self.loadingScreenNumber = nil
                }
                return
            }
            let source = CGImageSourceCreateWithURL(url as CFURL, nil)
            let image = source.flatMap {
                CGImageSourceCreateImageAtIndex($0, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary)
            }
            DispatchQueue.main.async { [weak self] in
                guard let self, self.wallpaperRequest == request else { return }
                self.loadingWallpaperURL = nil
                self.loadingScreenNumber = nil
                if let image {
                    self.wallpaperView.layer?.contents = image
                    self.wallpaperURL = url
                    self.wallpaperModDate = modDate
                    self.wallpaperScreenNumber = screenNumber.map { NSNumber(value: $0) }
                } else if self.wallpaperScreenNumber?.intValue != screenNumber {
                    self.wallpaperView.layer?.contents = nil
                    self.wallpaperURL = nil
                    self.wallpaperModDate = nil
                    self.wallpaperScreenNumber = nil
                }
                self.updateMaterial()
            }
        }
    }

    private func updateMaterial() {
        let hasWallpaper = wallpaperView.layer?.contents != nil
        let isFullscreen = window?.styleMask.contains(.fullScreen) == true
        let isDesktopMode = appearanceConfig.mode == "desktop"
        let reduceTransparency = NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency
        let glassEnabled = !reduceTransparency
            && isDesktopMode
            && appearanceConfig.engine != .off
            && (appearanceConfig.engine == .system ? appearanceConfig.glassIntensity > 0.01 : true)

        if let window {
            window.appearance = NSAppearance(named: appearanceConfig.isLight ? .aqua : .darkAqua)
        }

        let useFullscreenWallpaper = glassEnabled && hasWallpaper && isFullscreen
        wallpaperView.isHidden = !useFullscreenWallpaper

        var resolvedEngine = appearanceConfig.engine
        if (resolvedEngine == .liquidRegular || resolvedEngine == .liquidClear) && liquidGlassView == nil {
            resolvedEngine = .material
        }

        let activeView: NSView?
        if glassEnabled {
            switch resolvedEngine {
            case .liquidRegular, .liquidClear:
                activeView = liquidGlassView
            case .material:
                activeView = useFullscreenWallpaper ? materialWithinView : materialBehindView
            case .system:
                activeView = materialView
            case .off:
                activeView = nil
            }
        } else {
            activeView = nil
        }

        var candidateViews: [NSView] = [materialView, materialBehindView, materialWithinView]
        if let liquidGlassView {
            candidateViews.append(liquidGlassView)
        }
        for view in candidateViews where view !== activeView {
            view.isHidden = true
            if view.superview != nil {
                view.removeFromSuperview()
            }
        }

        guard glassEnabled, let activeView else {
            let solidColor: NSColor = appearanceConfig.tintHex != nil
                ? appearanceConfig.parsedTintColor(alpha: 1.0)
                : .windowBackgroundColor
            layer?.backgroundColor = solidColor.cgColor
            if let window {
                window.isOpaque = true
                window.backgroundColor = solidColor
            }
            for sub in subviews {
                (sub as? PanelWKWebView)?.setDrawsBackground(true)
            }
            return
        }

        if activeView.superview !== self {
            activeView.frame = bounds
            activeView.autoresizingMask = [.width, .height]
            addSubview(activeView, positioned: .above, relativeTo: wallpaperView)
        }
        activeView.isHidden = false
        layer?.backgroundColor = NSColor.clear.cgColor
        if let window {
            window.isOpaque = false
            window.backgroundColor = NSColor.white.withAlphaComponent(0.001)
        }
        for sub in subviews {
            (sub as? PanelWKWebView)?.setDrawsBackground(false)
        }

        switch resolvedEngine {
        case .liquidRegular, .liquidClear:
            guard let liquidGlassView else { break }
            liquidGlassView.setValue(resolvedEngine == .liquidClear ? 1 : 0, forKey: "style")
            liquidGlassView.setValue(CGFloat(0), forKey: "cornerRadius")
            let tintAlpha = CGFloat(max(0.0, min(0.45, appearanceConfig.tintAlpha * 0.45)))
            let tint = tintAlpha > 0.01 ? appearanceConfig.parsedTintColor(alpha: tintAlpha) : nil
            liquidGlassView.setValue(tint, forKey: "tintColor")

        case .material:
            let materialTarget = useFullscreenWallpaper ? materialWithinView : materialBehindView
            let tintAlpha = CGFloat(max(0.02, min(0.5, appearanceConfig.tintAlpha * 0.55)))
            let bgColor = appearanceConfig.parsedTintColor(alpha: tintAlpha)
            let style = NSMaterialView.Effect.MaterialStyle(
                backgroundColor: bgColor,
                tintColor: .clear,
                saturationFactor: CGFloat(appearanceConfig.saturation),
                brightnessFactor: CGFloat(appearanceConfig.brightness),
                blurRadius: CGFloat(appearanceConfig.effectiveBlurRadius)
            )
            let effect = NSMaterialView.Effect(active: style, inactive: style)
            materialTarget.effect = effect

        case .system:
            materialView.material = useFullscreenWallpaper ? .titlebar : .underWindowBackground
            materialView.blendingMode = useFullscreenWallpaper ? .withinWindow : .behindWindow
            let percent = appearanceConfig.glassIntensity
            if percent >= 100 {
                materialView.maskImage = nil
            } else {
                let mask = NSImage(size: NSSize(width: 1, height: 1))
                mask.lockFocus()
                NSColor(white: 1, alpha: max(0, min(100, percent)) / 100).setFill()
                NSRect(x: 0, y: 0, width: 1, height: 1).fill()
                mask.unlockFocus()
                materialView.maskImage = mask
            }

        case .off:
            break
        }
    }
}
