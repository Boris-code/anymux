import AppKit
import SwiftTerm
import WebKit

/// Owns the bridge for one primary document. Hidden workbench tabs can keep
/// their terminal state while the document remains loaded.
@MainActor
final class NativeTerminalWorkspace {
    private final class Stream {
        var connection: NativeTerminalConnection?
        var panes: [String: NativeTerminalViewport] = [:]
        var active = false
        var metrics: CGSize?
        var transitionTokens: [String: UInt64] = [:]
        var nextTransitionToken: UInt64 = 0
        var activeExitPanes: Set<String> = []
        var activeIncomingPanes: Set<String> = []
        var exitSnapshotViews: [String: NSView] = [:]
        var drawerFrozenPanes: Set<String> = []
        var cachedTheme: [String: Any] = [:]
        var cachedTypography: [String: Any] = [:]
        var cachedAppearanceRev: Int?
        var deferredFrames: [String: [NativeTerminalWire.Event]] = [:]
        var deferredBytes: [String: Int] = [:]
        var lastScrollPublishAt: [String: TimeInterval] = [:]
        var lastReportedAlternate: [String: Bool] = [:]
    }

    nonisolated static func indexTransitions(
        _ transitions: [NativeTerminalBridgePolicy.NativeTerminalPaneTransition]
    ) -> [String: NativeTerminalBridgePolicy.NativeTerminalPaneTransition] {
        Dictionary(transitions.map { ($0.paneId, $0) }, uniquingKeysWith: { _, latest in latest })
    }

    private static let transitionAnimationKey = "anymux.stageTransition"
    private static let maxDeferredBytesPerPane = 4 * 1024 * 1024

    private static func layerTransform(tx: CGFloat, ty: CGFloat, scale: CGFloat, pivot: CGPoint) -> CATransform3D {
        var t = CATransform3DIdentity
        t = CATransform3DTranslate(t, pivot.x + tx, pivot.y + ty, 0)
        t = CATransform3DScale(t, scale, scale, 1)
        t = CATransform3DTranslate(t, -pivot.x, -pivot.y, 0)
        return t
    }

    private weak var webView: WKWebView?
    private let overlay = NativeTerminalOverlay(frame: .zero)
    private let endpoint: PanelEndpoint
    private let pin: () -> Data?
    private let onUnavailable: () -> Void
    private var streams: [String: Stream] = [:]
    private var stageClipToken: UInt64 = 0

    init(webView: WKWebView, endpoint: PanelEndpoint, pin: @escaping () -> Data?,
         onUnavailable: @escaping () -> Void) {
        self.webView = webView
        self.endpoint = endpoint
        self.pin = pin
        self.onUnavailable = onUnavailable
        TerminalView.warmSharedMetalContext()
        if let parent = webView.superview {
            overlay.frame = webView.frame
            overlay.autoresizingMask = [.width, .height]
            parent.addSubview(overlay, positioned: .above, relativeTo: webView)
        }
    }

    func receive(_ body: [String: Any]) {
        guard let action = body["action"] as? String, let id = body["id"] as? String,
              id.range(of: #"\A[A-Za-z0-9._:-]{1,96}\z"#, options: .regularExpression) != nil else { return }
        if action == "open" {
            guard let url = body["url"] as? String else { return }
            open(id: id, url: url)
            return
        }
        guard let stream = streams[id] else { return }
        switch action {
        case "send":
            if let data = body["data"] as? String { stream.connection?.send(data) }
        case "close": remove(id)
        case "appearance": updateAppearance(body, stream: stream)
        case "geometry": updateGeometry(body, id: id, stream: stream)
        case "focus", "paste", "search", "open-link":
            guard let paneId = body["paneId"] as? String, let pane = stream.panes[paneId],
                  stream.active, !pane.isHidden else { return }
            switch action {
            case "focus": pane.window?.makeFirstResponder(pane.surface)
            case "paste":
                if let text = body["text"] as? String {
                    pane.surface.pasteText(text, forceBracketedPaste: body["forceBracketedPaste"] as? Bool == true)
                }
            case "search": pane.surface.showTerminalFind()
            case "open-link":
                if let text = body["url"] as? String, let url = URL(string: text),
                   let scheme = url.scheme?.lowercased(), ["http", "https"].contains(scheme), url.host != nil {
                    NSWorkspace.shared.open(url)
                }
            default: break
            }
        default:
            break
        }
    }

    func reset() {
        for id in Array(streams.keys) { remove(id) }
        overlay.setStageClip(nil)
    }

    func detach() {
        reset()
        overlay.setStageClip(nil)
        overlay.removeFromSuperview()
    }

    private func open(id: String, url: String) {
        guard let webView, streams[id] == nil, streams.count < 32 else { return }
        guard let request = NativeTerminalBridgePolicy.request(url, endpoint: endpoint.url) else {
            publish(id, ["type": "close", "code": 1008, "reason": "unsupported window stream endpoint"])
            return
        }
        let stream = Stream()
        streams[id] = stream
        let store = webView.configuration.websiteDataStore.httpCookieStore
        Task { [weak self, weak stream] in
            let cookies = await store.allCookies()
            guard let self, let stream, streams[id] === stream else { return }
            var authorized = request
            if let socket = request.url, let cookie = NativeTerminalBridgePolicy.cookies(cookies, for: socket) {
                authorized.setValue(cookie, forHTTPHeaderField: "Cookie")
            }
            let certificate = authorized.url?.scheme == "wss"
                && authorized.url?.host.map(PanelEndpointResolver.isLoopback) == true ? pin() : nil
            let connection = NativeTerminalConnection(request: authorized, pinnedDER: certificate) { [weak self, weak stream] event in
                guard let self, let stream, streams[id] === stream else { return }
                dispatch(event, id: id, stream: stream)
            }
            stream.connection = connection
            connection.start()
        }
    }

    private func dispatch(_ event: NativeTerminalConnection.Event, id: String, stream: Stream) {
        switch event {
        case .open:
            publish(id, ["type": "open"])
        case let .message(data):
            applyControlMessage(data, stream: stream)
            publish(id, ["type": "message", "data": data])
        case let .frame(paneId, frame):
            guard let pane = makePane(paneId, id: id, stream: stream) else { return }
            let incomingBytes: Int
            switch frame {
            case let .snapshot(_, bytes): incomingBytes = bytes.count
            case let .output(bytes): incomingBytes = bytes.count
            }
            let isTransitioning = stream.activeIncomingPanes.contains(paneId) || stream.activeExitPanes.contains(paneId)
            let isHiddenInactive = !stream.active && pane.isHidden
            if (isTransitioning || isHiddenInactive) && pane.surface.hasRenderedSnapshot {
                let currentBytes = stream.deferredBytes[paneId] ?? 0
                if currentBytes + incomingBytes > Self.maxDeferredBytesPerPane {
                    flushDeferredFrames(paneId: paneId, id: id, stream: stream)
                    applyFrame(frame, to: pane, paneId: paneId, id: id, stream: stream)
                    return
                }
                switch frame {
                case .snapshot:
                    stream.deferredFrames[paneId] = [frame]
                    stream.deferredBytes[paneId] = incomingBytes
                case .output:
                    stream.deferredFrames[paneId, default: []].append(frame)
                    stream.deferredBytes[paneId] = currentBytes + incomingBytes
                }
                return
            }
            if stream.deferredFrames[paneId] != nil {
                flushDeferredFrames(paneId: paneId, id: id, stream: stream)
            }
            applyFrame(frame, to: pane, paneId: paneId, id: id, stream: stream)
        case let .close(code, reason):
            remove(id)
            publish(id, ["type": "close", "code": code, "reason": reason])
        case let .error(message):
            publish(id, ["type": "error", "message": message])
        }
    }

    private func applyControlMessage(_ data: String, stream: Stream) {
        guard let payload = try? JSONSerialization.jsonObject(with: Data(data.utf8)) as? [String: Any],
              let type = payload["type"] as? String else { return }
        if type == "pane-exit", let paneId = payload["paneId"] as? String {
            removePane(paneId, from: stream)
        } else if type == "layout", let panes = payload["panes"] as? [[String: Any]] {
            let terminalPanes = panes.filter { $0["kind"] == nil || $0["kind"] as? String == "terminal" }
            let active = Set(terminalPanes.compactMap { $0["id"] as? String })
            for paneId in Array(stream.panes.keys) where !active.contains(paneId) {
                removePane(paneId, from: stream)
            }
            for entry in terminalPanes {
                guard let paneId = entry["id"] as? String, let pane = stream.panes[paneId],
                      let cols = entry["width"] as? Int, let rows = entry["height"] as? Int else { continue }
                if pane.isHidden || stream.activeExitPanes.contains(paneId) { continue }
                let grid = NativeTerminalGrid(cols: cols, rows: rows)
                if grid.isValid { pane.surface.applyGrid(grid) }
            }
        }
    }

    private func applyFrame(
        _ frame: NativeTerminalWire.Event,
        to pane: NativeTerminalViewport,
        paneId: String,
        id: String,
        stream: Stream
    ) {
        switch frame {
        case let .snapshot(grid, _):
            let history = stream.connection?.snapshotHistory(paneId: paneId)
            pane.surface.replaceSnapshot(frame, historyLines: history?.lines ?? 0)
            publish(id, ["type": "frame", "kind": "snapshot", "paneId": paneId,
                         "cols": grid.cols, "rows": grid.rows,
                         "historyLines": history?.lines ?? 0, "historyTotal": history?.total ?? 0])
        case let .output(bytes):
            pane.surface.render(frame)
            stream.connection?.acknowledge(paneId: paneId, bytes: bytes.count)
        }
    }

    private func flushDeferredFrames(paneId: String, id: String, stream: Stream) {
        stream.deferredBytes.removeValue(forKey: paneId)
        guard let frames = stream.deferredFrames.removeValue(forKey: paneId),
              !frames.isEmpty,
              let pane = stream.panes[paneId] else { return }
        for frame in frames {
            applyFrame(frame, to: pane, paneId: paneId, id: id, stream: stream)
        }
    }

    private func clearStageClipIfIdle(token: UInt64) {
        guard stageClipToken == token,
              !streams.values.contains(where: { !$0.activeIncomingPanes.isEmpty || !$0.activeExitPanes.isEmpty }) else {
            return
        }
        overlay.setStageClip(nil)
    }

    private func makePane(_ paneId: String, id: String, stream: Stream) -> NativeTerminalViewport? {
        if let pane = stream.panes[paneId] { return pane }
        guard stream.panes.count < 128,
              paneId.range(of: #"\A%[0-9]{1,10}\z"#, options: .regularExpression) != nil else { return nil }
        let pane = NativeTerminalViewport(frame: .zero)
        overlay.addPane(pane)
        do { try pane.surface.startMetal() } catch {
            pane.removeFromSuperview()
            onUnavailable()
            return nil
        }
        pane.setVisibleAreas([])
        pane.surface.onInput = { [weak stream] bytes in
            guard let stream, stream.active else { return false }
            return stream.connection?.sendInput(bytes, paneId: paneId) ?? false
        }
        pane.surface.onInteraction = { [weak self, weak stream] event in
            guard let self, let stream, streams[id] === stream else { return }
            publishInteraction(event, id: id, paneId: paneId)
        }
        stream.panes[paneId] = pane
        return pane
    }

    private func updateAppearance(_ body: [String: Any], stream: Stream) {
        let hasInlineTheme = body["theme"] != nil
        let hasInlineTypography = body["typography"] != nil
        let theme = body["theme"] as? [String: Any] ?? stream.cachedTheme
        let typography = body["typography"] as? [String: Any] ?? stream.cachedTypography
        let revision = (body["revision"] as? NSNumber)?.intValue
        stream.cachedTheme = theme
        stream.cachedTypography = typography
        if let revision {
            stream.cachedAppearanceRev = revision
        } else if hasInlineTheme || hasInlineTypography {
            stream.cachedAppearanceRev = nil
        }
        let appliedRevision = revision ?? (hasInlineTheme || hasInlineTypography ? nil : stream.cachedAppearanceRev)
        for pane in stream.panes.values {
            pane.surface.applyAppearance(theme: theme, typography: typography, revision: appliedRevision)
        }
    }

    private func removeExitSnapshot(paneId: String, from stream: Stream) {
        guard let snapshotView = stream.exitSnapshotViews.removeValue(forKey: paneId) else { return }
        snapshotView.layer?.removeAnimation(forKey: Self.transitionAnimationKey)
        snapshotView.removeFromSuperview()
    }

    private func unfreezeDrawerPanes(in stream: Stream) {
        guard !stream.drawerFrozenPanes.isEmpty else { return }
        for paneId in Array(stream.drawerFrozenPanes) {
            stream.drawerFrozenPanes.remove(paneId)
            stream.panes[paneId]?.setFrozenSnapshot(nil, backingScale: 1)
        }
    }

    private func updateGeometry(_ body: [String: Any], id: String, stream: Stream) {
        guard let viewport = body["viewport"] as? [String: Any],
              let width = viewport["width"] as? CGFloat, width.isFinite, width > 0,
              let height = viewport["height"] as? CGFloat, height.isFinite, height > 0,
              let panes = body["panes"] as? [[String: Any]], panes.count <= 128 else { return }
        let scale = CGSize(width: overlay.bounds.width / width, height: overlay.bounds.height / height)
        guard scale.width.isFinite, scale.height.isFinite, scale.width > 0, scale.height > 0 else { return }
        overlay.uiScale = scale
        let blocked = body["blocked"] as? Bool == true
        let obscured = body["obscured"] as? Bool ?? blocked
        let inlineTheme = body["theme"] as? [String: Any]
        let inlineFont = body["typography"] as? [String: Any]
        if let inlineTheme { stream.cachedTheme = inlineTheme }
        if let inlineFont { stream.cachedTypography = inlineFont }
        let appearanceRev = (body["appearanceRev"] as? NSNumber)?.intValue
        if let appearanceRev {
            stream.cachedAppearanceRev = appearanceRev
        } else if inlineTheme != nil || inlineFont != nil {
            stream.cachedAppearanceRev = nil
        }
        let theme = stream.cachedTheme
        let font = stream.cachedTypography
        let effectiveRev = appearanceRev ?? (inlineTheme == nil && inlineFont == nil ? stream.cachedAppearanceRev : nil)
        let rawDim = NativeAppearanceConfig.doubleValue(body["inactivePaneDim"])
            ?? NativeAppearanceConfig.doubleValue(font["inactivePaneDim"])
            ?? NativeAppearanceConfig.doubleValue(theme["inactivePaneDim"])
        let inactiveAlpha: CGFloat = rawDim.map { CGFloat(1.0 - max(0.0, min(85.0, $0)) / 100.0) } ?? 0.84
        let focusedPaneId = body["focusedPaneId"] as? String
        let transition = (!blocked && !obscured) ? NativeTerminalBridgePolicy.parseTransition(body["transition"], scale: scale) : nil
        let incomingById = Self.indexTransitions(transition?.incoming ?? [])
        let outgoingById = Self.indexTransitions(transition?.outgoing ?? [])
        stream.active = panes.contains { $0["visible"] as? Bool == true }
        let drawerTransition = body["drawerTransition"] as? Bool == true && !obscured && stream.active
        var currentClipToken = stageClipToken
        if let transition {
            stageClipToken &+= 1
            currentClipToken = stageClipToken
            overlay.setStageClip(transition.stageClip)
        } else if obscured || !stream.active {
            stageClipToken &+= 1
            currentClipToken = stageClipToken
            unfreezeDrawerPanes(in: stream)
            let cancelledIncoming = Array(stream.activeIncomingPanes)
            stream.activeIncomingPanes.removeAll()
            for paneId in cancelledIncoming {
                flushDeferredFrames(paneId: paneId, id: id, stream: stream)
            }
            clearStageClipIfIdle(token: currentClipToken)
        }
        var shown = Set<String>()
        for entry in panes {
            guard let paneId = entry["paneId"] as? String, entry["visible"] as? Bool == true,
                  let frame = rect(entry, scale: scale), !frame.isEmpty,
                  let pane = makePane(paneId, id: id, stream: stream) else { continue }
            let incomingSpec = incomingById[paneId]
            let preserveIncoming = (transition == nil)
                && !blocked && !obscured
                && stream.activeIncomingPanes.contains(paneId)
                && pane.frame == frame && !pane.isHidden
            var activeIncomingToken: UInt64 = 0
            let targetAlpha: CGFloat = focusedPaneId == nil || focusedPaneId == paneId ? 1 : inactiveAlpha
            if !preserveIncoming {
                let wasTransitioning = stream.activeIncomingPanes.contains(paneId) || stream.activeExitPanes.contains(paneId)
                stream.nextTransitionToken &+= 1
                let token = stream.nextTransitionToken
                activeIncomingToken = token
                stream.transitionTokens[paneId] = token
                stream.activeExitPanes.remove(paneId)
                stream.activeIncomingPanes.remove(paneId)
                removeExitSnapshot(paneId: paneId, from: stream)
                if wasTransitioning {
                    flushDeferredFrames(paneId: paneId, id: id, stream: stream)
                }

                CATransaction.begin()
                CATransaction.setDisableActions(true)
                pane.layer?.removeAnimation(forKey: Self.transitionAnimationKey)
                pane.layer?.transform = CATransform3DIdentity
                pane.layer?.zPosition = incomingSpec != nil ? 20 : 0
                CATransaction.commit()

                pane.frame = frame
                pane.alphaValue = targetAlpha
            } else {
                stream.activeExitPanes.remove(paneId)
            }
            pane.surface.applyAppearance(theme: theme, typography: font, revision: effectiveRev)
            let stage = (entry["clip"] as? [String: Any]).flatMap { rect($0, scale: scale) } ?? overlay.bounds
            let clip = frame.intersection(stage).intersection(overlay.bounds)
            let occlusions = (entry["occlusions"] as? [[String: Any]] ?? []).prefix(32).compactMap { rect($0, scale: scale) }
            let pieces = obscured ? [] : NativeTerminalBridgePolicy.visibleAreas(in: clip, avoiding: occlusions)
            pane.setVisibleAreas(pieces.map { $0.offsetBy(dx: -frame.minX, dy: -frame.minY) })
            pane.setHitTestingEnabled(!blocked)
            pane.surface.inputAllowed = !blocked && !pane.isHidden && entry["inputAllowed"] as? Bool == true
            if blocked || pane.isHidden { releaseFocus(pane) }
            shown.insert(paneId)

            if drawerTransition {
                if !pane.isSnapshotFrozen, pane.surface.hasRenderedSnapshot,
                   let snapshot = pane.surface.captureMetalSnapshot() {
                    pane.setFrozenSnapshot(snapshot, backingScale: pane.window?.backingScaleFactor ?? 2.0)
                    stream.drawerFrozenPanes.insert(paneId)
                }
            } else if stream.drawerFrozenPanes.remove(paneId) != nil || pane.isSnapshotFrozen {
                pane.setFrozenSnapshot(nil, backingScale: 1)
            }

            if let spec = incomingSpec, let transition, let layer = pane.layer, !preserveIncoming {
                let token = activeIncomingToken
                stream.activeIncomingPanes.insert(paneId)
                let pivot = CGPoint(x: spec.pivotX ?? frame.width * 0.5, y: spec.pivotY ?? frame.height * 0.5)
                let fromTransform = Self.layerTransform(tx: spec.dx, ty: spec.dy, scale: spec.scale, pivot: pivot)
                let transformAnim = NativeMotionTokens.transformAnimation(
                    from: fromTransform,
                    to: CATransform3DIdentity,
                    duration: transition.duration,
                    spring: transition.spring
                )
                let opacityAnim = NativeMotionTokens.opacityAnimation(
                    from: Float(spec.opacity),
                    to: Float(targetAlpha),
                    duration: transition.duration
                )
                let group = NativeMotionTokens.animationGroup(
                    animations: [transformAnim, opacityAnim],
                    duration: transition.duration
                )

                CATransaction.begin()
                CATransaction.setCompletionBlock { [weak self, weak stream, weak pane] in
                    Task { @MainActor in
                        guard let self, let stream, let pane, stream.transitionTokens[paneId] == token else { return }
                        stream.activeIncomingPanes.remove(paneId)
                        pane.layer?.zPosition = 0
                        self.flushDeferredFrames(paneId: paneId, id: id, stream: stream)
                        self.clearStageClipIfIdle(token: currentClipToken)
                    }
                }
                layer.add(group, forKey: Self.transitionAnimationKey)
                CATransaction.commit()
            } else if !stream.activeIncomingPanes.contains(paneId),
                      !stream.activeExitPanes.contains(paneId),
                      stream.deferredFrames[paneId] != nil {
                flushDeferredFrames(paneId: paneId, id: id, stream: stream)
            }
        }
        for (paneId, pane) in stream.panes where !shown.contains(paneId) {
            pane.surface.inputAllowed = false
            pane.setHitTestingEnabled(false)
            releaseFocus(pane)

            if let spec = outgoingById[paneId], let transition, !pane.isHidden, !obscured, let layer = pane.layer {
                stream.nextTransitionToken &+= 1
                let token = stream.nextTransitionToken
                stream.transitionTokens[paneId] = token
                stream.activeIncomingPanes.remove(paneId)
                stream.activeExitPanes.insert(paneId)
                let pivot = CGPoint(x: spec.pivotX ?? pane.bounds.width * 0.5, y: spec.pivotY ?? pane.bounds.height * 0.5)
                let endTransform = Self.layerTransform(tx: spec.dx, ty: spec.dy, scale: spec.scale, pivot: pivot)
                let startTransform = layer.presentation()?.transform ?? layer.transform
                let startOpacity = layer.presentation()?.opacity ?? Float(pane.alphaValue)
                let exitDuration = transition.exitDuration ?? max(0.12, transition.duration * 0.86)

                let transformAnim = NativeMotionTokens.transformAnimation(
                    from: startTransform,
                    to: endTransform,
                    duration: exitDuration,
                    spring: transition.spring
                )
                let opacityAnim = NativeMotionTokens.opacityAnimation(
                    from: startOpacity,
                    to: Float(spec.opacity),
                    duration: exitDuration
                )
                let group = NativeMotionTokens.animationGroup(
                    animations: [transformAnim, opacityAnim],
                    duration: exitDuration
                )

                let snapshot = pane.surface.captureMetalSnapshot()
                let backingScale = pane.window?.backingScaleFactor ?? 2.0
                let contentSize = pane.surface.frame.size
                if stream.drawerFrozenPanes.remove(paneId) != nil || pane.isSnapshotFrozen {
                    pane.setFrozenSnapshot(nil, backingScale: 1)
                }

                if let snapshot {
                    removeExitSnapshot(paneId: paneId, from: stream)
                    CATransaction.begin()
                    CATransaction.setDisableActions(true)
                    pane.layer?.removeAnimation(forKey: Self.transitionAnimationKey)
                    pane.layer?.transform = CATransform3DIdentity
                    pane.layer?.zPosition = 0
                    pane.alphaValue = 1
                    CATransaction.commit()
                    pane.setVisibleAreas([])

                    let snapshotView = overlay.addExitSnapshot(
                        snapshot,
                        frame: pane.frame,
                        contentSize: contentSize,
                        backingScale: backingScale,
                        zPosition: 10
                    )
                    stream.exitSnapshotViews[paneId] = snapshotView

                    CATransaction.begin()
                    CATransaction.setCompletionBlock { [weak self, weak stream] in
                        Task { @MainActor in
                            guard let self, let stream, stream.transitionTokens[paneId] == token else { return }
                            stream.activeExitPanes.remove(paneId)
                            self.removeExitSnapshot(paneId: paneId, from: stream)
                            self.flushDeferredFrames(paneId: paneId, id: id, stream: stream)
                            self.clearStageClipIfIdle(token: currentClipToken)
                        }
                    }
                    CATransaction.begin()
                    CATransaction.setDisableActions(true)
                    snapshotView.alphaValue = CGFloat(spec.opacity)
                    snapshotView.layer?.transform = endTransform
                    CATransaction.commit()
                    snapshotView.layer?.add(group, forKey: Self.transitionAnimationKey)
                    CATransaction.commit()
                } else {
                    CATransaction.begin()
                    CATransaction.setCompletionBlock { [weak self, weak stream, weak pane] in
                        Task { @MainActor in
                            guard let self, let stream, let pane, stream.transitionTokens[paneId] == token else { return }
                            stream.activeExitPanes.remove(paneId)
                            CATransaction.begin()
                            CATransaction.setDisableActions(true)
                            pane.layer?.removeAnimation(forKey: Self.transitionAnimationKey)
                            pane.layer?.transform = CATransform3DIdentity
                            pane.layer?.zPosition = 0
                            pane.alphaValue = 1
                            CATransaction.commit()
                            pane.setVisibleAreas([])
                            self.flushDeferredFrames(paneId: paneId, id: id, stream: stream)
                            self.clearStageClipIfIdle(token: currentClipToken)
                        }
                    }
                    CATransaction.begin()
                    CATransaction.setDisableActions(true)
                    layer.zPosition = 10
                    pane.alphaValue = 0
                    layer.transform = endTransform
                    CATransaction.commit()
                    layer.add(group, forKey: Self.transitionAnimationKey)
                    CATransaction.commit()
                }
            } else if stream.activeExitPanes.contains(paneId) && !obscured && stream.active && transition == nil {
                continue
            } else {
                let wasTransitioning = stream.activeIncomingPanes.contains(paneId) || stream.activeExitPanes.contains(paneId)
                stream.nextTransitionToken &+= 1
                stream.transitionTokens[paneId] = stream.nextTransitionToken
                stream.activeIncomingPanes.remove(paneId)
                stream.activeExitPanes.remove(paneId)
                if stream.drawerFrozenPanes.remove(paneId) != nil || pane.isSnapshotFrozen {
                    pane.setFrozenSnapshot(nil, backingScale: 1)
                }
                removeExitSnapshot(paneId: paneId, from: stream)
                CATransaction.begin()
                CATransaction.setDisableActions(true)
                pane.layer?.removeAnimation(forKey: Self.transitionAnimationKey)
                pane.layer?.transform = CATransform3DIdentity
                pane.layer?.zPosition = 0
                pane.alphaValue = 1
                CATransaction.commit()
                pane.setVisibleAreas([])
                if wasTransitioning {
                    flushDeferredFrames(paneId: paneId, id: id, stream: stream)
                }
            }
        }
        if let transition {
            let maxDuration = max(transition.duration, transition.exitDuration ?? 0)
            Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: UInt64((maxDuration + 0.14) * 1_000_000_000))
                self?.clearStageClipIfIdle(token: currentClipToken)
            }
        }
        if let pane = shown.sorted().first.flatMap({ stream.panes[$0] }) {
            let size = pane.surface.cellSize
            let metrics = CGSize(width: size.width / scale.width, height: size.height / scale.height)
            if stream.metrics != metrics {
                stream.metrics = metrics
                publish(id, ["type": "metrics", "cellWidth": metrics.width, "cellHeight": metrics.height])
            }
        }
    }

    private func rect(_ body: [String: Any], scale: CGSize) -> CGRect? {
        guard let x = body["x"] as? CGFloat, let y = body["y"] as? CGFloat,
              let width = body["width"] as? CGFloat, let height = body["height"] as? CGFloat,
              [x, y, width, height].allSatisfy({ $0.isFinite && abs($0) <= 100_000 }),
              width > 0, height > 0 else { return nil }
        return CGRect(x: x * scale.width, y: y * scale.height, width: width * scale.width, height: height * scale.height)
    }

    private func publishInteraction(_ event: NativeTerminalSurface.Interaction, id: String, paneId: String) {
        switch event {
        case .focus: publish(id, ["type": "focus", "paneId": paneId])
        case let .menu(location, selection):
            let point = overlay.convert(location, from: nil)
            publish(id, ["type": "menu", "paneId": paneId, "selection": selection ?? "",
                         "x": point.x / overlay.uiScale.width, "y": point.y / overlay.uiScale.height])
        case let .link(link): publish(id, ["type": "link", "paneId": paneId, "url": link])
        case let .linkAt(text, column):
            publish(id, ["type": "link-at", "paneId": paneId, "text": text, "column": column])
        case let .shortcut(key, shift, alt):
            publish(id, ["type": "shortcut", "paneId": paneId, "data": key, "shift": shift, "alt": alt, "meta": !alt])
        case let .upload(files, kind): publish(id, ["type": "upload", "paneId": paneId, "files": files, "what": kind])
        case let .scroll(position, alternate):
            if let stream = streams[id] {
                let now = ProcessInfo.processInfo.systemUptime
                let atEdge = position <= 0.05 || position >= 0.99
                let alternateChanged = stream.lastReportedAlternate[paneId] != alternate
                if !atEdge, !alternateChanged,
                   let lastAt = stream.lastScrollPublishAt[paneId],
                   now - lastAt < 0.1 {
                    return
                }
                stream.lastScrollPublishAt[paneId] = now
                stream.lastReportedAlternate[paneId] = alternate
            }
            publish(id, ["type": "scroll", "paneId": paneId, "position": position, "alternate": alternate])
        case let .feedback(message):
            webView?.callAsyncJavaScript(
                "window.AppShell?.toast?.(message)",
                arguments: ["message": message],
                in: nil,
                in: .page,
                completionHandler: nil
            )
        }
    }

    private func publish(_ id: String, _ body: [String: Any]) {
        guard let webView else { return }
        var payload = body
        payload["id"] = id
        webView.callAsyncJavaScript("window.__anymuxNativeTerminalEvent?.(event)", arguments: ["event": payload],
                                    in: nil, in: .page, completionHandler: nil)
    }

    private func releaseFocus(_ pane: NativeTerminalViewport) {
        guard let window = pane.window, let responder = window.firstResponder as? NSView,
              responder.isDescendant(of: pane) else { return }
        window.makeFirstResponder(webView)
    }

    private func removePane(_ paneId: String, from stream: Stream) {
        stream.activeIncomingPanes.remove(paneId)
        stream.activeExitPanes.remove(paneId)
        stream.drawerFrozenPanes.remove(paneId)
        stream.transitionTokens.removeValue(forKey: paneId)
        stream.deferredFrames.removeValue(forKey: paneId)
        stream.deferredBytes.removeValue(forKey: paneId)
        stream.lastScrollPublishAt.removeValue(forKey: paneId)
        stream.lastReportedAlternate.removeValue(forKey: paneId)
        removeExitSnapshot(paneId: paneId, from: stream)
        guard let pane = stream.panes.removeValue(forKey: paneId) else { return }
        pane.setFrozenSnapshot(nil, backingScale: 1)
        releaseFocus(pane)
        pane.removeFromSuperview()
    }

    private func remove(_ id: String) {
        guard let stream = streams.removeValue(forKey: id) else { return }
        stream.connection?.stop()
        stream.activeIncomingPanes.removeAll()
        stream.activeExitPanes.removeAll()
        stream.drawerFrozenPanes.removeAll()
        stream.transitionTokens.removeAll()
        stream.deferredFrames.removeAll()
        stream.deferredBytes.removeAll()
        stream.lastScrollPublishAt.removeAll()
        stream.lastReportedAlternate.removeAll()
        for paneId in Array(stream.exitSnapshotViews.keys) { removeExitSnapshot(paneId: paneId, from: stream) }
        for paneId in Array(stream.panes.keys) { removePane(paneId, from: stream) }
        clearStageClipIfIdle(token: stageClipToken)
    }
}

@MainActor
private final class NativeTerminalOverlay: NSView {
    private final class FlippedClipView: NSView {
        override var isFlipped: Bool { true }
    }

    var uiScale = CGSize(width: 1, height: 1)
    private let stageClipView = FlippedClipView()
    private var activeClipRect: CGRect?
    override var isFlipped: Bool { true }

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        stageClipView.wantsLayer = true
        stageClipView.layer?.masksToBounds = true
        stageClipView.frame = bounds
        addSubview(stageClipView)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    func addPane(_ pane: NSView) {
        stageClipView.addSubview(pane)
    }

    func addExitSnapshot(
        _ image: CGImage,
        frame: CGRect,
        contentSize: CGSize,
        backingScale: CGFloat,
        zPosition: CGFloat
    ) -> NSView {
        let container = FlippedClipView(frame: frame)
        container.wantsLayer = true
        container.layer?.masksToBounds = true
        container.layer?.zPosition = zPosition
        let resolvedSize = contentSize.width > 0 && contentSize.height > 0 ? contentSize : frame.size
        let imageView = NativeTerminalSnapshotView(frame: CGRect(origin: .zero, size: resolvedSize))
        imageView.backingScale = backingScale
        imageView.cgImage = image
        container.addSubview(imageView)
        stageClipView.addSubview(container)
        return container
    }

    override func layout() {
        super.layout()
        if activeClipRect == nil {
            stageClipView.frame = bounds
            stageClipView.bounds = bounds
            stageClipView.layer?.cornerRadius = 0
        }
    }

    func setStageClip(_ rect: CGRect?) {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        defer { CATransaction.commit() }
        if let rect, !rect.isEmpty {
            activeClipRect = rect
            stageClipView.frame = rect
            stageClipView.bounds = CGRect(origin: rect.origin, size: rect.size)
            stageClipView.layer?.cornerRadius = 12
            stageClipView.layer?.cornerCurve = .continuous
        } else {
            activeClipRect = nil
            stageClipView.frame = bounds
            stageClipView.bounds = bounds
            stageClipView.layer?.cornerRadius = 0
        }
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        guard let hit = super.hitTest(point), hit !== self, hit !== stageClipView else { return nil }
        return hit
    }
}
