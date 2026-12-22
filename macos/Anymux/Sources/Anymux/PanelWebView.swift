import AppKit
import Foundation
import Metal
import Security
import SwiftUI
import WebKit

/// Resolves and hot-refreshes the active loopback leaf certificate pin after
/// in-panel certificate rotation (`tls/current.json`, `service-state.json`, or
/// in-place `cert.pem` overwrite) without restarting the macOS client.
enum PanelTLSPinRefresher {
    static func candidateCertificatePaths(
        certificatePath: String?,
        dataDirectory: URL? = nil
    ) -> [String] {
        var paths: [String] = []
        var seen: Set<String> = []
        func appendUnique(_ rawPath: String?) {
            guard let trimmed = rawPath?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !trimmed.isEmpty else { return }
            let standardized = URL(fileURLWithPath: trimmed).standardizedFileURL.path
            if seen.insert(standardized).inserted {
                paths.append(standardized)
            }
        }

        let dirs = resolveDirectories(certificatePath: certificatePath, dataDirectory: dataDirectory)
        if let tlsDir = dirs.tlsDir {
            let currentJSON = tlsDir.appendingPathComponent("current.json")
            appendUnique(readConfinedPathField("cert", in: currentJSON, confinedTo: tlsDir))
        }
        if let dataDir = dirs.dataDir {
            let serviceStateJSON = dataDir.appendingPathComponent("service-state.json")
            let boundary = dirs.tlsDir ?? dataDir
            appendUnique(readConfinedPathField("tlsCertificate", in: serviceStateJSON, confinedTo: boundary))
        }
        appendUnique(certificatePath)
        if let tlsDir = dirs.tlsDir {
            appendUnique(tlsDir.appendingPathComponent("cert.pem").path)
        }
        return paths
    }

    static func latestCertificateDER(
        certificatePath: String?,
        dataDirectory: URL? = nil,
        fallback: Data? = nil
    ) -> Data? {
        for path in candidateCertificatePaths(certificatePath: certificatePath, dataDirectory: dataDirectory) {
            if let der = PanelEndpointResolver.loadCertificateDER(at: path) {
                return der
            }
        }
        return fallback
    }

    static func refreshedCertificateDER(
        matching serverDER: Data,
        certificatePath: String?,
        dataDirectory: URL? = nil
    ) -> Data? {
        for path in candidateCertificatePaths(certificatePath: certificatePath, dataDirectory: dataDirectory) {
            if let der = PanelEndpointResolver.loadCertificateDER(at: path), der == serverDER {
                return der
            }
        }
        return nil
    }

    private static func resolveDirectories(
        certificatePath: String?,
        dataDirectory: URL?
    ) -> (tlsDir: URL?, dataDir: URL?) {
        var tlsDir: URL?
        var dataDir: URL?
        if let raw = certificatePath?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty {
            let certURL = URL(fileURLWithPath: raw).standardizedFileURL
            let parent = certURL.deletingLastPathComponent()
            if parent.lastPathComponent == "tls" {
                tlsDir = parent
                dataDir = parent.deletingLastPathComponent()
            } else {
                let grandParent = parent.deletingLastPathComponent()
                let greatGrandParent = grandParent.deletingLastPathComponent()
                if grandParent.lastPathComponent == "leaves", greatGrandParent.lastPathComponent == "tls" {
                    tlsDir = greatGrandParent
                    dataDir = greatGrandParent.deletingLastPathComponent()
                }
            }
        }
        if let explicitDataDir = dataDirectory?.standardizedFileURL {
            if dataDir == nil { dataDir = explicitDataDir }
            if tlsDir == nil { tlsDir = explicitDataDir.appendingPathComponent("tls", isDirectory: true) }
        }
        return (tlsDir, dataDir)
    }

    private static func readConfinedPathField(_ field: String, in jsonURL: URL, confinedTo root: URL) -> String? {
        guard let data = try? Data(contentsOf: jsonURL),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let raw = object[field] as? String else {
            return nil
        }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let candidate = URL(fileURLWithPath: trimmed, relativeTo: jsonURL.deletingLastPathComponent())
            .resolvingSymlinksInPath()
            .standardizedFileURL
        let rootResolved = root.resolvingSymlinksInPath().standardizedFileURL
        let rootPrefix = rootResolved.path.hasSuffix("/") ? rootResolved.path : rootResolved.path + "/"
        guard candidate.path.hasPrefix(rootPrefix) else { return nil }
        return candidate.path
    }
}

struct PanelWebView: NSViewRepresentable {
    @ObservedObject var model: AppModel

    func makeCoordinator() -> Coordinator {
        Coordinator(model: model, endpoint: model.endpoint)
    }

    func makeNSView(context: Context) -> PanelBackgroundView {
        let configuration = WKWebViewConfiguration()
        for name in Coordinator.allHandlerNames {
            if name == Coordinator.localTerminalHandlerName,
               !LocalTerminalBridge.allows(model.endpoint.url, endpoint: model.endpoint.url) { continue }
            configuration.userContentController.add(context.coordinator, name: name)
        }
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = true
        configuration.websiteDataStore = model.usesIsolatedWebData ? .nonPersistent() : .default()

        let webView = PanelWKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        webView.allowsMagnification = true
        let background = webView.makeGlassContainer(integratedTitlebar: true)
        context.coordinator.attachPrimary(webView, nativeTerminal: model.nativeTerminalEnabled)
        model.attach(webView: webView)
        context.coordinator.load(model.initialLoadURL(), in: webView)
        return background
    }

    func updateNSView(_ view: PanelBackgroundView, context: Context) {
        context.coordinator.setNativeTerminal(model.nativeTerminalEnabled, publish: true)
    }

    static func dismantleNSView(_ view: PanelBackgroundView, coordinator: Coordinator) {
        coordinator.detachTerminals()
        coordinator.closeAllChildWindows()
        guard let webView = view.subviews.compactMap({ $0 as? WKWebView }).first else { return }
        for name in Coordinator.allHandlerNames {
            webView.configuration.userContentController.removeScriptMessageHandler(forName: name)
        }
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate,
        WKScriptMessageHandler, WKDownloadDelegate, NSWindowDelegate {
        static let notificationHandlerName = "anymuxNotification"
        static let actionHandlerName = "anymuxAction"
        static let clipboardHandlerName = "anymuxClipboard"
        static let openWindowHandlerName = "anymuxOpenWindow"
        static let openBrowserHandlerName = "anymuxOpenBrowser"
        static let appearanceHandlerName = "anymuxAppearance"
        static let nativeTerminalHandlerName = "anymuxNativeTerminal"
        static let localTerminalHandlerName = "anymuxLocalTerminal"
        /// What a panel from before the rename calls each handler. The app answers
        /// both, so it keeps working with servers that have not been updated.
        static let legacyHandlerNames: [String: String] = [
            "tmuxPanelNotification": notificationHandlerName,
            "tmuxPanelAction": actionHandlerName,
            "tmuxPanelClipboard": clipboardHandlerName,
            "tmuxPanelOpenWindow": openWindowHandlerName,
            "tmuxPanelOpenBrowser": openBrowserHandlerName,
            "tmuxPanelAppearance": appearanceHandlerName,
        ]
        static var allHandlerNames: [String] {
            [
                notificationHandlerName,
                actionHandlerName,
                clipboardHandlerName,
                openWindowHandlerName,
                openBrowserHandlerName,
                appearanceHandlerName,
                nativeTerminalHandlerName,
                localTerminalHandlerName,
            ] + legacyHandlerNames.keys.sorted()
        }
        static var childHandlerNames: [String] {
            allHandlerNames.filter { $0 != nativeTerminalHandlerName && $0 != localTerminalHandlerName }
        }
        static let maximumClipboardBytes = 1_048_576
        static let maximumClipboardImageBytes = 16_777_216
        static let maximumWindowHTMLBytes = 67_108_864

        private weak var model: AppModel?
        private weak var primaryWebView: WKWebView?
        private let endpoint: PanelEndpoint
        private let dataDirectory: URL?
        private var currentPinnedDER: Data?
        private var nativeTerminalEnabled: Bool?
        private var nativeTerminals: NativeTerminalWorkspace?
        private var localTerminals: LocalTerminalBridge?
        private var childWindows: [ObjectIdentifier: NSWindowController] = [:]
        private var appearanceConfig = PanelBackgroundView.initialAppearance
        private var downloadDestinations: [ObjectIdentifier: (temporary: URL, final: URL)] = [:]

        init(model: AppModel, endpoint: PanelEndpoint) {
            self.model = model
            self.endpoint = endpoint
            self.dataDirectory = model.desktop.usesLegacyService ? nil : model.desktop.dataDirectory
            self.currentPinnedDER = endpoint.pinnedCertificateDER
        }

        func load(_ url: URL, in webView: WKWebView) {
            webView.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData))
        }

        func attachPrimary(_ webView: WKWebView, nativeTerminal: Bool) {
            primaryWebView = webView
            setNativeTerminal(nativeTerminal, publish: false)
        }

        func setNativeTerminal(_ requested: Bool, publish: Bool) {
            guard let webView = primaryWebView else { return }
            let address = endpoint.url
            let enabled = requested && MTLCreateSystemDefaultDevice() != nil
                && (address.scheme == "https" || address.host.map(PanelEndpointResolver.isLoopback) == true)
            guard enabled != nativeTerminalEnabled else { return }
            nativeTerminalEnabled = enabled
            var source = "document.documentElement.classList.add('tmux-native-shell', 'tmux-native-titlebar')"
            if PanelWKWebView.supportsBackgroundTransparency {
                source += "; window.__anymuxTransparency = true; window.__tmuxPanelTransparency = true; window.__anymuxGlassEngine = 'material'"
                if PanelBackgroundView.supportsLiquidGlass { source += "; window.__anymuxLiquidGlass = true" }
            }
            source += "; window.__anymuxNativeTerminal = \(enabled); window.__anymuxNativeTerminalTransitions = \(enabled)"
            let controller = webView.configuration.userContentController
            controller.removeAllUserScripts()
            controller.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true))
            if enabled {
                nativeTerminals = NativeTerminalWorkspace(webView: webView, endpoint: endpoint, pin: { [weak self] in
                    guard let self else { return nil }
                    return PanelTLSPinRefresher.latestCertificateDER(
                        certificatePath: self.endpoint.certificatePath,
                        dataDirectory: self.dataDirectory,
                        fallback: self.currentPinnedDER
                    )
                }, onUnavailable: { [weak model] in
                    Task { @MainActor in model?.fallbackToWebTerminal() }
                })
            } else {
                nativeTerminals?.detach()
                nativeTerminals = nil
            }
            if publish, webView.url != nil {
                webView.evaluateJavaScript("window.__anymuxNativeTerminal = \(enabled); window.__anymuxNativeTerminalTransitions = \(enabled); dispatchEvent(new Event('anymux-native-terminal-change'))")
            }
        }

        func resetTerminals() {
            localTerminals?.reset()
            localTerminals = nil
            nativeTerminals?.reset()
        }

        func detachTerminals() {
            localTerminals?.reset()
            localTerminals = nil
            nativeTerminals?.detach()
            nativeTerminals = nil
        }

        func closeAllChildWindows() {
            let controllers = Array(childWindows.values)
            childWindows.removeAll()
            for controller in controllers {
                if let window = controller.window {
                    window.delegate = nil
                    if let webView = window.contentView?.subviews.compactMap({ $0 as? WKWebView }).first {
                        detachChildWebView(webView)
                    }
                }
                controller.close()
            }
        }

        private func detachChildWebView(_ webView: WKWebView) {
            for name in Self.childHandlerNames {
                webView.configuration.userContentController.removeScriptMessageHandler(forName: name)
            }
            webView.navigationDelegate = nil
            webView.uiDelegate = nil
        }

        private func makeChildUserContentController() -> WKUserContentController {
            let controller = WKUserContentController()
            for name in Self.childHandlerNames {
                controller.add(self, name: name)
            }
            var source = "document.documentElement.classList.add('tmux-native-shell')"
            if PanelWKWebView.supportsBackgroundTransparency {
                source += "; window.__anymuxTransparency = true; window.__tmuxPanelTransparency = true; window.__anymuxGlassEngine = 'material'"
                if PanelBackgroundView.supportsLiquidGlass { source += "; window.__anymuxLiquidGlass = true" }
            }
            source += "; window.__anymuxNativeTerminal = false; window.__anymuxNativeTerminalTransitions = false"
            controller.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true))
            return controller
        }

        func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
            (webView as? PanelWKWebView)?.resetTitlebarDragRegions()
            guard webView === primaryWebView else { return }
            resetTerminals()
            model?.markLoading()
        }

        func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
            let panel = endpoint.url
            guard webView === primaryWebView, let page = webView.url,
                  LocalTerminalBridge.allows(page, endpoint: panel),
                  var origin = URLComponents(url: page, resolvingAgainstBaseURL: false) else { return }
            origin.query = nil
            origin.fragment = nil
            origin.path = ""
            if origin.port == (origin.scheme == "https" ? 443 : 80) { origin.port = nil }
            guard let expectedOrigin = origin.string else { return }
            localTerminals = LocalTerminalBridge { [weak webView] event, done in
                guard let webView, LocalTerminalBridge.allows(webView.url, endpoint: panel) else {
                    done(false)
                    return
                }
                // A navigation can commit between scheduling and executing the script.
                webView.callAsyncJavaScript("""
                    if (location.origin !== origin || location.pathname !== path ||
                        typeof window.__anymuxLocalTerminalEvent !== 'function') return false;
                    window.__anymuxLocalTerminalEvent?.(event);
                    return true;
                    """, arguments: ["event": event, "origin": expectedOrigin, "path": page.path],
                    in: nil, in: .page) { result in
                        done((try? result.get()) as? Bool == true)
                    }
            }
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            if webView === primaryWebView { resetTerminals() }
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            if webView === primaryWebView {
                model?.markReady()
            }
            (webView as? PanelWKWebView)?.publishFullscreenState()
            (webView as? PanelWKWebView)?.publishActivityState(force: true)
        }

        func webView(
            _ webView: WKWebView,
            didFail navigation: WKNavigation!,
            withError error: Error
        ) {
            guard webView === primaryWebView else { return }
            model?.handleNavigationFailure(error: error)
        }

        func webView(
            _ webView: WKWebView,
            didFailProvisionalNavigation navigation: WKNavigation!,
            withError error: Error
        ) {
            guard webView === primaryWebView else { return }
            model?.handleNavigationFailure(error: error)
        }

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.frameInfo.isMainFrame,
                  let sourceURL = message.frameInfo.request.url,
                  PanelEndpointResolver.isSameOrigin(sourceURL, as: endpoint.url) else {
                return
            }
            let name = Self.legacyHandlerNames[message.name] ?? message.name
            if name == Self.localTerminalHandlerName {
                guard let webView = message.webView, webView === primaryWebView,
                      LocalTerminalBridge.allows(sourceURL, endpoint: endpoint.url),
                      LocalTerminalBridge.allows(webView.url, endpoint: endpoint.url),
                      let body = message.body as? [String: Any] else { return }
                localTerminals?.receive(body)
                return
            }
            if name == Self.nativeTerminalHandlerName, message.webView === primaryWebView,
               PanelEndpointResolver.isAllowedPrimaryDocument(sourceURL, as: endpoint.url),
               let body = message.body as? [String: Any] {
                nativeTerminals?.receive(body)
                return
            }

            if name == Self.notificationHandlerName,
               let payload = NativeNotificationPayload(messageBody: message.body) {
                Task { await NativeNotificationCenter.shared.deliver(payload) }
                return
            }
            if name == Self.actionHandlerName,
               let body = message.body as? [String: Any],
               body["action"] as? String == "toggleFullscreen" {
                model?.toggleFullScreen()
                return
            }
            if name == Self.actionHandlerName,
               let body = message.body as? [String: Any],
               body["action"] as? String == "titlebarDragRegions" {
                (message.webView as? PanelWKWebView)?.updateTitlebarDragRegions(body)
                return
            }
            if name == Self.appearanceHandlerName,
               let body = message.body as? [String: Any] {
                appearanceConfig = NativeAppearanceConfig(messageBody: body, fallback: appearanceConfig)
                (primaryWebView as? PanelWKWebView)?.applyAppearance(appearanceConfig)
                for controller in childWindows.values {
                    let child = controller.window?.contentView?.subviews.compactMap({ $0 as? PanelWKWebView }).first
                    child?.applyAppearance(appearanceConfig)
                }
                return
            }
            if name == Self.clipboardHandlerName,
               let body = message.body as? [String: Any] {
                copyToPasteboard(body)
                return
            }
            if name == Self.openBrowserHandlerName,
               let body = message.body as? [String: Any] {
                NativeBrowserLauncher.open(body, relativeTo: endpoint.url)
                return
            }
            if name == Self.openWindowHandlerName,
               let body = message.body as? [String: Any] {
                openNativeWindow(body)
            }
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void
        ) {
            guard let url = navigationAction.request.url else {
                decisionHandler(.cancel)
                return
            }

            if navigationAction.shouldPerformDownload, isTrusted(webView) {
                decisionHandler(.download)
                return
            }

            if navigationAction.targetFrame?.isMainFrame == true {
                if webView === primaryWebView {
                    if PanelEndpointResolver.isAllowedPrimaryDocument(url, as: endpoint.url) {
                        decisionHandler(.allow)
                    } else if PanelEndpointResolver.isSameOrigin(url, as: endpoint.url) {
                        decisionHandler(.cancel)
                    } else {
                        openExternalHTTPURL(url)
                        decisionHandler(.cancel)
                    }
                    return
                }
                if isInternal(url, in: webView) {
                    decisionHandler(.allow)
                    return
                }
            }

            if navigationAction.targetFrame?.isMainFrame == false {
                decisionHandler(.allow)
                return
            }

            openExternalHTTPURL(url)
            decisionHandler(.cancel)
        }

        func webView(
            _ webView: WKWebView,
            createWebViewWith configuration: WKWebViewConfiguration,
            for navigationAction: WKNavigationAction,
            windowFeatures: WKWindowFeatures
        ) -> WKWebView? {
            guard navigationAction.targetFrame == nil,
                  isTrusted(webView) else { return nil }
            if let url = navigationAction.request.url,
               !isInternal(url, in: webView) {
                openExternalHTTPURL(url)
                return nil
            }

            let width = max(640, windowFeatures.width?.doubleValue ?? 1000)
            let height = max(480, windowFeatures.height?.doubleValue ?? 720)
            configuration.userContentController = makeChildUserContentController()
            return makeChildWindow(
                configuration: configuration,
                title: "Anymux",
                width: width,
                height: height
            )
        }

        func webViewDidClose(_ webView: WKWebView) {
            if webView === primaryWebView { resetTerminals() }
            webView.window?.close()
        }

        func windowWillClose(_ notification: Notification) {
            guard let window = notification.object as? NSWindow,
                  let webView = window.contentView?.subviews.compactMap({ $0 as? WKWebView }).first else { return }
            detachChildWebView(webView)
            childWindows.removeValue(forKey: ObjectIdentifier(webView))
        }

        func webView(
            _ webView: WKWebView,
            navigationAction: WKNavigationAction,
            didBecome download: WKDownload
        ) {
            download.delegate = self
        }

        func download(
            _ download: WKDownload,
            decideDestinationUsing response: URLResponse,
            suggestedFilename: String,
            completionHandler: @escaping @MainActor @Sendable (URL?) -> Void
        ) {
            let panel = NSSavePanel()
            panel.canCreateDirectories = true
            panel.nameFieldStringValue = suggestedFilename
            panel.begin { [weak self] result in
                guard let self, result == .OK, let finalURL = panel.url else {
                    completionHandler(nil)
                    return
                }
                let temporaryURL = finalURL.deletingLastPathComponent()
                    .appendingPathComponent(".\(UUID().uuidString).download")
                self.downloadDestinations[ObjectIdentifier(download)] = (temporaryURL, finalURL)
                completionHandler(temporaryURL)
            }
        }

        func downloadDidFinish(_ download: WKDownload) {
            guard let destination = downloadDestinations.removeValue(
                forKey: ObjectIdentifier(download)
            ) else { return }
            do {
                if FileManager.default.fileExists(atPath: destination.final.path) {
                    _ = try FileManager.default.replaceItemAt(
                        destination.final,
                        withItemAt: destination.temporary
                    )
                } else {
                    try FileManager.default.moveItem(
                        at: destination.temporary,
                        to: destination.final
                    )
                }
            } catch {
                showDownloadError(error.localizedDescription)
            }
        }

        func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
            if let destination = downloadDestinations.removeValue(
                forKey: ObjectIdentifier(download)
            ) {
                try? FileManager.default.removeItem(at: destination.temporary)
            }
            showDownloadError(error.localizedDescription)
        }

        private func isTrusted(_ webView: WKWebView) -> Bool {
            webView === primaryWebView || childWindows[ObjectIdentifier(webView)] != nil
        }

        private func copyToPasteboard(_ body: [String: Any]) {
            let pasteboard = NSPasteboard.general
            if let text = body["text"] as? String,
               !text.isEmpty,
               text.utf8.count <= Self.maximumClipboardBytes {
                pasteboard.clearContents()
                pasteboard.setString(text, forType: .string)
                return
            }
            let maximumBase64Bytes = Self.maximumClipboardImageBytes * 4 / 3 + 4
            guard let base64 = body["pngBase64"] as? String,
                  base64.utf8.count <= maximumBase64Bytes,
                  let data = Data(base64Encoded: base64),
                  data.count <= Self.maximumClipboardImageBytes else { return }
            pasteboard.clearContents()
            pasteboard.setData(data, forType: .png)
        }

        private func isInternal(_ url: URL, in webView: WKWebView) -> Bool {
            if PanelEndpointResolver.isSameOrigin(url, as: endpoint.url) { return true }
            guard isTrusted(webView) else { return false }
            return url.scheme?.lowercased() == "about" || url.scheme?.lowercased() == "blob"
        }

        private func openNativeWindow(_ body: [String: Any]) {
            guard let primaryWebView else { return }
            let width = max(640, min(2400, (body["width"] as? NSNumber)?.doubleValue ?? 1000))
            let height = max(480, min(1600, (body["height"] as? NSNumber)?.doubleValue ?? 720))
            let title = String((body["title"] as? String ?? "Anymux").prefix(200))
            let configuration = WKWebViewConfiguration()
            configuration.userContentController = makeChildUserContentController()
            configuration.preferences.javaScriptCanOpenWindowsAutomatically = true
            configuration.websiteDataStore = primaryWebView.configuration.websiteDataStore

            if let html = body["html"] as? String,
               html.utf8.count <= Self.maximumWindowHTMLBytes {
                makeChildWindow(configuration: configuration, title: title, width: width, height: height)
                    .loadHTMLString(html, baseURL: endpoint.url)
                return
            }
            guard let rawURL = body["url"] as? String,
                  let url = URL(string: rawURL, relativeTo: endpoint.url)?.absoluteURL,
                  PanelEndpointResolver.isSameOrigin(url, as: endpoint.url) else { return }
            makeChildWindow(configuration: configuration, title: title, width: width, height: height)
                .load(URLRequest(url: url))
        }

        private func makeChildWindow(
            configuration: WKWebViewConfiguration,
            title: String,
            width: Double,
            height: Double
        ) -> WKWebView {
            let child = PanelWKWebView(frame: .zero, configuration: configuration)
            child.navigationDelegate = self
            child.uiDelegate = self
            child.allowsMagnification = true
            let window = PanelChildWindow(
                contentRect: NSRect(x: 0, y: 0, width: width, height: height),
                styleMask: [.titled, .closable, .miniaturizable, .resizable],
                backing: .buffered,
                defer: false
            )
            window.title = title
            window.contentView = child.makeGlassContainer()
            child.applyAppearance(appearanceConfig)
            window.delegate = self
            window.center()
            let controller = NSWindowController(window: window)
            childWindows[ObjectIdentifier(child)] = controller
            controller.showWindow(nil)
            NSApp.activate(ignoringOtherApps: true)
            return child
        }

        private func showDownloadError(_ message: String) {
            let alert = NSAlert()
            alert.alertStyle = .warning
            alert.messageText = "文件导出失败"
            alert.informativeText = message
            if let window = NSApp.keyWindow {
                alert.beginSheetModal(for: window)
            } else {
                alert.runModal()
            }
        }

        private func openExternalHTTPURL(_ url: URL) {
            guard let scheme = url.scheme?.lowercased(),
                  scheme == "http" || scheme == "https" else { return }
            NSWorkspace.shared.open(url)
        }

        func webView(
            _ webView: WKWebView,
            didReceive challenge: URLAuthenticationChallenge,
            completionHandler: @escaping @MainActor @Sendable (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
        ) {
            guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
                  let trust = challenge.protectionSpace.serverTrust,
                  PanelEndpointResolver.isLoopback(challenge.protectionSpace.host),
                  var pinned = currentPinnedDER ?? (endpoint.certificatePath != nil
                      ? PanelTLSPinRefresher.latestCertificateDER(
                          certificatePath: endpoint.certificatePath,
                          dataDirectory: dataDirectory
                      )
                      : nil),
                  let certificates = SecTrustCopyCertificateChain(trust) as? [SecCertificate],
                  let serverCertificate = certificates.first else {
                completionHandler(.performDefaultHandling, nil)
                return
            }

            let serverData = SecCertificateCopyData(serverCertificate) as Data
            if serverData != pinned,
               let freshDER = PanelTLSPinRefresher.refreshedCertificateDER(
                   matching: serverData,
                   certificatePath: endpoint.certificatePath,
                   dataDirectory: dataDirectory
               ) {
                currentPinnedDER = freshDER
                pinned = freshDER
            }
            guard serverData == pinned else {
                completionHandler(.cancelAuthenticationChallenge, nil)
                return
            }
            completionHandler(.useCredential, URLCredential(trust: trust))
        }

    }
}

@MainActor
final class PanelWKWebView: WKWebView {
    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        let modifiers = event.modifierFlags.intersection([.command, .shift, .option, .control])
        let key = event.charactersIgnoringModifiers?.lowercased() ?? ""
        let commandOnly = modifiers.contains(.command) &&
            !modifiers.contains(.option) && !modifiers.contains(.control)
        let isPaneShortcut = commandOnly &&
            (key == "d" ||
             (key == "w" && !modifiers.contains(.shift)) ||
             (key == "x" && modifiers.contains(.shift)))
        if isPaneShortcut {
            if !event.isARepeat {
                dispatchPaneShortcut(key: key, shift: modifiers.contains(.shift))
            }
            return true
        }
        return super.performKeyEquivalent(with: event)
    }

    private func dispatchPaneShortcut(key: String, shift: Bool) {
        let webKey = key == "w" ? "x" : key
        let webShift = key == "w" ? true : shift
        let script = "document.dispatchEvent(new KeyboardEvent('keydown',{key:'\(webKey)',metaKey:true,shiftKey:\(webShift)}))"
        evaluateJavaScript(script)
    }


    private var integratedTitlebar = false
    private weak var titlebarDragArea: PanelTitlebarDragView?
    private var titlebarDragHeight: NSLayoutConstraint?
    private var lastTitlebarDragRegions: TitlebarDragRegionsPayload?
    private var lastDrawsBackground: Bool?
    private var isScreenSleeping = false
    private var isSessionInactive = false
    private var lastActivitySignal: NativeActivitySignal?
    nonisolated(unsafe) private var activityObserverTokens: [NSObjectProtocol] = []
    nonisolated(unsafe) private var workspaceObserverTokens: [NSObjectProtocol] = []

    deinit {
        NotificationCenter.default.removeObserver(self)
        for token in activityObserverTokens {
            NotificationCenter.default.removeObserver(token)
        }
        for token in workspaceObserverTokens {
            NSWorkspace.shared.notificationCenter.removeObserver(token)
        }
    }

    func applyAppearance(_ config: NativeAppearanceConfig) {
        (superview as? PanelBackgroundView)?.applyAppearance(config)
    }

    func setGlassIntensity(_ percent: Double) {
        applyAppearance(NativeAppearanceConfig(
            glassIntensity: max(0, min(100, percent)),
            mode: "desktop",
            engine: .system,
            blurRadius: (percent / 100.0) * 30.0,
            saturation: 1.35,
            brightness: 0.0,
            tintHex: nil,
            tintAlpha: 0.22,
            isLight: false
        ))
    }

    func makeGlassContainer(integratedTitlebar: Bool = false) -> PanelBackgroundView {
        self.integratedTitlebar = integratedTitlebar
        let background = PanelBackgroundView(frame: frame)
        frame = background.bounds
        autoresizingMask = [.width, .height]
        background.addSubview(self)
        if integratedTitlebar {
            // Keep a native drag target above the web toolbar, without
            // intercepting its buttons or the system window controls.
            let dragArea = PanelTitlebarDragView()
            titlebarDragArea = dragArea
            let height = dragArea.heightAnchor.constraint(equalToConstant: 8)
            titlebarDragHeight = height
            dragArea.translatesAutoresizingMaskIntoConstraints = false
            background.addSubview(dragArea)
            NSLayoutConstraint.activate([
                dragArea.topAnchor.constraint(equalTo: background.topAnchor),
                dragArea.leadingAnchor.constraint(equalTo: background.leadingAnchor, constant: 80),
                dragArea.trailingAnchor.constraint(equalTo: background.trailingAnchor),
                height,
            ])
        }
        return background
    }

    func updateTitlebarDragRegions(_ body: [String: Any]) {
        guard integratedTitlebar,
              let payload = TitlebarDragRegionsPayload(body: body) else { return }
        lastTitlebarDragRegions = payload
        applyTitlebarDragRegions()
    }

    func resetTitlebarDragRegions() {
        lastTitlebarDragRegions = nil
        titlebarDragArea?.exclusions = []
        titlebarDragHeight?.constant = 8
    }

    private func applyTitlebarDragRegions() {
        guard integratedTitlebar,
              let dragArea = titlebarDragArea,
              let heightConstraint = titlebarDragHeight,
              let payload = lastTitlebarDragRegions,
              let resolved = payload.resolved(forViewWidth: bounds.width) else { return }
        if dragArea.exclusions != resolved.exclusions {
            dragArea.exclusions = resolved.exclusions
        }
        if abs(heightConstraint.constant - resolved.height) > 0.01 {
            heightConstraint.constant = resolved.height
        }
    }

    override func layout() {
        super.layout()
        applyTitlebarDragRegions()
    }

    static var supportsBackgroundTransparency: Bool {
        instancesRespond(to: NSSelectorFromString("_setDrawsBackground:"))
    }

    override init(frame: NSRect, configuration: WKWebViewConfiguration) {
        super.init(frame: frame, configuration: configuration)
        configureTransparentBackground()
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        configureTransparentBackground()
    }

    func setDrawsBackground(_ draws: Bool) {
        guard lastDrawsBackground != draws else { return }
        lastDrawsBackground = draws
        // On macOS the public under-page color does not disable WebKit's page
        // backing. This guarded WebKit SPI is also used for child windows;
        // advertise the capability only while the setter is available.
        if responds(to: NSSelectorFromString("_setDrawsBackground:")) {
            underPageBackgroundColor = draws ? .windowBackgroundColor : .clear
            setValue(draws, forKey: "drawsBackground")
        }
    }

    private func configureTransparentBackground() {
        setDrawsBackground(true)
    }

    override func cancelOperation(_ sender: Any?) {
        if FullscreenEscapeGuard.shouldBlockCancelOperation(in: window) {
            return
        }
        nextResponder?.tryToPerform(#selector(NSResponder.cancelOperation(_:)), with: sender)
    }

    private func removeActivityObservers() {
        for token in activityObserverTokens {
            NotificationCenter.default.removeObserver(token)
        }
        activityObserverTokens.removeAll()
        for token in workspaceObserverTokens {
            NSWorkspace.shared.notificationCenter.removeObserver(token)
        }
        workspaceObserverTokens.removeAll()
    }

    private func installActivityObservers(for window: NSWindow) {
        removeActivityObservers()
        guard integratedTitlebar else { return }
        let center = NotificationCenter.default
        let publish: @Sendable (Notification) -> Void = { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.publishActivityState()
            }
        }
        let windowNames: [Notification.Name] = [
            NSWindow.didChangeOcclusionStateNotification,
            NSWindow.didMiniaturizeNotification,
            NSWindow.didDeminiaturizeNotification,
            NSWindow.didResignKeyNotification,
            NSWindow.didBecomeKeyNotification,
        ]
        for name in windowNames {
            activityObserverTokens.append(center.addObserver(forName: name, object: window, queue: .main, using: publish))
        }
        let appNames: [Notification.Name] = [
            NSApplication.didResignActiveNotification,
            NSApplication.didBecomeActiveNotification,
            NSApplication.didHideNotification,
            NSApplication.didUnhideNotification,
        ]
        for name in appNames {
            activityObserverTokens.append(center.addObserver(forName: name, object: NSApp, queue: .main, using: publish))
        }
        let workspaceCenter = NSWorkspace.shared.notificationCenter
        workspaceObserverTokens.append(workspaceCenter.addObserver(
            forName: NSWorkspace.screensDidSleepNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.isScreenSleeping = true
                self?.publishActivityState()
            }
        })
        workspaceObserverTokens.append(workspaceCenter.addObserver(
            forName: NSWorkspace.screensDidWakeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.isScreenSleeping = false
                self?.publishActivityState()
            }
        })
        workspaceObserverTokens.append(workspaceCenter.addObserver(
            forName: NSWorkspace.sessionDidResignActiveNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.isSessionInactive = true
                self?.publishActivityState()
            }
        })
        workspaceObserverTokens.append(workspaceCenter.addObserver(
            forName: NSWorkspace.sessionDidBecomeActiveNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.isSessionInactive = false
                self?.publishActivityState()
            }
        })
    }

    override func viewWillMove(toWindow newWindow: NSWindow?) {
        NotificationCenter.default.removeObserver(self, name: NSWindow.willEnterFullScreenNotification, object: nil)
        NotificationCenter.default.removeObserver(self, name: NSWindow.didEnterFullScreenNotification, object: nil)
        NotificationCenter.default.removeObserver(self, name: NSWindow.didExitFullScreenNotification, object: nil)
        removeActivityObservers()
        super.viewWillMove(toWindow: newWindow)
        guard let newWindow else { return }
        if integratedTitlebar {
            if newWindow.frameAutosaveName != "AnymuxMainWindow" {
                newWindow.setFrameAutosaveName("AnymuxMainWindow")
            }
            PanelTitlebarDragView.configureIntegratedTitlebar(for: newWindow)
            titlebarDragArea?.isHidden = newWindow.styleMask.contains(.fullScreen)
        }
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(willEnterFullscreen),
            name: NSWindow.willEnterFullScreenNotification,
            object: newWindow
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(didEnterFullscreen),
            name: NSWindow.didEnterFullScreenNotification,
            object: newWindow
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(didExitFullscreen),
            name: NSWindow.didExitFullScreenNotification,
            object: newWindow
        )
        installActivityObservers(for: newWindow)
    }

    func publishActivityState(force: Bool = false) {
        guard integratedTitlebar, let window else { return }
        let signal = NativeActivityResolver.resolve(
            isVisible: window.isVisible && !NSApp.isHidden,
            isMiniaturized: window.isMiniaturized,
            isOccluded: !window.occlusionState.contains(.visible),
            isAppActive: NSApp.isActive,
            isKeyWindow: window.isKeyWindow,
            isScreenSleeping: isScreenSleeping,
            isSessionInactive: isSessionInactive
        )
        guard force || signal != lastActivitySignal else { return }
        lastActivitySignal = signal
        evaluateJavaScript(NativeActivityResolver.dispatchScript(for: signal))
    }

    func publishFullscreenState() {
        publishFullscreenState(window?.styleMask.contains(.fullScreen) == true)
    }

    @objc private func willEnterFullscreen() {
        if integratedTitlebar, let window {
            titlebarDragArea?.isHidden = true
            PanelTitlebarDragView.syncIntegratedToolbar(for: window, isFullscreen: true)
        }
    }

    @objc private func didEnterFullscreen() {
        if integratedTitlebar, let window {
            titlebarDragArea?.isHidden = true
            PanelTitlebarDragView.syncIntegratedToolbar(for: window, isFullscreen: true)
        }
        publishFullscreenState(true)
    }

    @objc private func didExitFullscreen() {
        if integratedTitlebar, let window {
            titlebarDragArea?.isHidden = false
            PanelTitlebarDragView.syncIntegratedToolbar(for: window, isFullscreen: false)
            applyTitlebarDragRegions()
        }
        publishFullscreenState(false)
    }

    private func publishFullscreenState(_ active: Bool) {
        let script = "document.dispatchEvent(new CustomEvent('anymux-native-fullscreen', {detail:{active:\(active)}}))"
        evaluateJavaScript(script)
    }
}
