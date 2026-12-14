import AppKit
import Combine
import Foundation
import UserNotifications
import WebKit

enum WebState: Equatable {
    case loading
    case ready
    case failed(String)

    var title: String {
        switch self {
        case .loading: "正在连接"
        case .ready: "网页已连接"
        case .failed: "网页连接失败"
        }
    }
}

@MainActor
final class AppModel: ObservableObject {
    private static let terminalPreference = "anymux.nativeTerminalMetal"
    @Published private(set) var endpoint: PanelEndpoint
    @Published private(set) var webViewID = UUID()
    @Published private(set) var nativeTerminalEnabled: Bool
    let usesIsolatedWebData: Bool
    let desktop = DesktopSetupManager()
    let permissions = MacPermissionsManager()

    @Published private(set) var webState: WebState = .loading
    @Published private(set) var panelService: ServiceState = .checking
    @Published private(set) var tmuxService: ServiceState = .checking
    @Published private(set) var notificationStatus: UNAuthorizationStatus = .notDetermined

    private weak var webView: WKWebView?
    var openPanelWindow: (() -> Void)?
    private var pendingNavigation: NativeNotificationPayload?
    nonisolated(unsafe) private var statusTimer: Timer?
    private var desktopObservation: AnyCancellable?
    private var lifecycleCancellables: Set<AnyCancellable> = []
    private var isAppBackgrounded = false
    private var lastServiceRefreshAt: Date?
    private var hasRefreshedPermissionsForSetup = false
    private var pendingHandoffToken: String?
    private var hasAttemptedExternalFallback = false

    init(endpoint: PanelEndpoint = PanelEndpointResolver.resolve()) {
        self.endpoint = endpoint
        let environment = ProcessInfo.processInfo.environment
        let renderer = environment["ANYMUX_TERMINAL_RENDERER"]
        usesIsolatedWebData = renderer != nil && SourceInstall.environmentValue("DATA_DIR", in: environment) != nil
            && SourceInstall.environmentValue("URL", in: environment) != nil
        nativeTerminalEnabled = renderer.map { $0 == "metal" } ?? UserDefaults.standard.bool(forKey: Self.terminalPreference)
        permissions.shouldRefreshOnActivate = { [weak self] in
            guard let self else { return false }
            return self.desktop.needsSetup || (self.desktop.isPresented && self.desktop.selectedSection == .permissions)
        }
        desktopObservation = desktop.$revision.dropFirst().sink { [weak self] _ in
            self?.applyDesktopState()
            self?.syncPermissionsForSetup()
        }
        desktop.$isChecking
            .removeDuplicates()
            .sink { [weak self] _ in
                self?.syncPermissionsForSetup()
            }
            .store(in: &lifecycleCancellables)
        NativeNotificationCenter.shared.activationHandler = { [weak self] payload in
            self?.openNotification(payload)
        }
        installLifecycleObservers()
        refreshServices()
        refreshNotificationStatus()
        syncPermissionsForSetup()
        syncStatusTimer()
    }

    deinit {
        statusTimer?.invalidate()
        statusTimer = nil
    }

    private func syncPermissionsForSetup() {
        if !desktop.isChecking && desktop.needsSetup {
            if !hasRefreshedPermissionsForSetup {
                hasRefreshedPermissionsForSetup = true
                permissions.refresh()
            }
        } else {
            hasRefreshedPermissionsForSetup = false
        }
    }

    private func installLifecycleObservers() {
        let center = NotificationCenter.default
        center.publisher(for: NSApplication.didBecomeActiveNotification)
            .receive(on: RunLoop.main)
            .sink { [weak self] _ in
                self?.setAppBackgrounded(false)
            }
            .store(in: &lifecycleCancellables)
        center.publisher(for: NSApplication.didResignActiveNotification)
            .receive(on: RunLoop.main)
            .sink { [weak self] _ in
                self?.setAppBackgrounded(true)
            }
            .store(in: &lifecycleCancellables)
        center.publisher(for: NSApplication.didHideNotification)
            .receive(on: RunLoop.main)
            .sink { [weak self] _ in
                self?.setAppBackgrounded(true)
            }
            .store(in: &lifecycleCancellables)
        center.publisher(for: NSApplication.didUnhideNotification)
            .receive(on: RunLoop.main)
            .sink { [weak self] _ in
                self?.setAppBackgrounded(!(NSApp?.isActive ?? true))
            }
            .store(in: &lifecycleCancellables)
    }

    func setAppBackgrounded(_ backgrounded: Bool) {
        guard isAppBackgrounded != backgrounded else { return }
        isAppBackgrounded = backgrounded
        syncStatusTimer()
        if !backgrounded {
            refreshNotificationStatus()
            if lastServiceRefreshAt.map({ Date().timeIntervalSince($0) >= 2 }) ?? true {
                refreshServices()
            }
        }
    }

    private func syncStatusTimer() {
        guard !usesIsolatedWebData, !isAppBackgrounded else {
            statusTimer?.invalidate()
            statusTimer = nil
            return
        }
        guard statusTimer == nil else { return }
        statusTimer = Timer.scheduledTimer(withTimeInterval: 15, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.refreshServices() }
        }
    }

    func setNativeTerminalEnabled(_ enabled: Bool) {
        guard enabled != nativeTerminalEnabled else { return }
        if !usesIsolatedWebData { UserDefaults.standard.set(enabled, forKey: Self.terminalPreference) }
        nativeTerminalEnabled = enabled
    }

    func fallbackToWebTerminal() {
        nativeTerminalEnabled = false
    }

    var menuBarSymbol: String {
        if panelService == .running && tmuxService == .running && webState == .ready {
            return "rectangle.connected.to.line.below"
        }
        if case .failed = webState { return "exclamationmark.triangle" }
        return "rectangle.split.2x2"
    }

    var notificationStatusTitle: String {
        switch notificationStatus {
        case .authorized: "原生通知已启用"
        case .denied: "原生通知已禁用"
        case .provisional: "原生通知为临时授权"
        case .ephemeral: "原生通知为临时授权"
        case .notDetermined: "启用原生通知"
        @unknown default: "检查通知权限"
        }
    }

    func attach(webView: WKWebView) {
        self.webView = webView
    }

    func initialLoadURL() -> URL {
        guard let token = pendingHandoffToken else { return endpoint.url }
        pendingHandoffToken = nil
        var components = URLComponents(url: endpoint.url, resolvingAgainstBaseURL: false)
        let encoded = token.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? ""
        components?.percentEncodedFragment = "handoff=" + encoded
        return components?.url ?? endpoint.url
    }

    private func applyDesktopState() {
        guard let next = desktop.endpoint else { return }
        let token = desktop.takeSessionToken()
        if next != endpoint || token != nil {
            hasAttemptedExternalFallback = false
            endpoint = next
            pendingHandoffToken = token
            webState = .loading
            webView = nil
            webViewID = UUID()
        }
        panelService = ServiceState(rawValue: desktop.status?.panelState ?? "") ?? .unavailable
        tmuxService = ServiceState(rawValue: desktop.status?.tmuxState ?? "") ?? .unavailable
    }

    func markLoading() {
        webState = .loading
    }

    func markReady() {
        hasAttemptedExternalFallback = false
        webState = .ready
        navigateIfNeeded()
    }

    func markFailed(_ message: String) {
        webState = .failed(message)
    }

    func handleNavigationFailure(error: Error) {
        let nsError = error as NSError
        let isLocalHTTP = endpoint.url.scheme?.lowercased() == "http"
            && endpoint.certificatePath != nil
            && PanelEndpointResolver.isLoopback(endpoint.url.host ?? "")
        let isConnectFailure = nsError.domain == NSURLErrorDomain
            && (nsError.code == NSURLErrorCannotConnectToHost || nsError.code == NSURLErrorTimedOut)
        if isLocalHTTP && isConnectFailure && !hasAttemptedExternalFallback && !desktop.isManaged {
            let refreshed = PanelEndpointResolver.resolve()
            if refreshed != endpoint {
                hasAttemptedExternalFallback = true
                endpoint = refreshed
                webState = .loading
                webView = nil
                webViewID = UUID()
                return
            }
            let fallback = PanelEndpointResolver.resolve(preferLocalLoopback: false)
            if fallback != endpoint {
                hasAttemptedExternalFallback = true
                endpoint = fallback
                webState = .loading
                webView = nil
                webViewID = UUID()
                return
            }
        }
        webState = .failed(error.localizedDescription)
    }

    func reload() {
        webState = .loading
        if !desktop.isManaged {
            let refreshed = PanelEndpointResolver.resolve()
            if refreshed != endpoint {
                hasAttemptedExternalFallback = false
                endpoint = refreshed
                webView = nil
                webViewID = UUID()
                return
            }
        }
        if let webView, webView.url != nil {
            webView.reload()
        } else {
            webView?.load(URLRequest(url: endpoint.url, cachePolicy: .reloadIgnoringLocalCacheData))
        }
    }

    func toggleFullScreen() {
        (webView?.window ?? NSApp.keyWindow)?.toggleFullScreen(nil)
    }

    func openInBrowser() {
        NSWorkspace.shared.open(endpoint.url)
    }

    func openLogs() {
        if desktop.isManaged {
            desktop.openPath(desktop.paths?.logs)
            return
        }
        NSWorkspace.shared.open(SourceInstall.logsURL())
    }

    func refreshServices() {
        guard !usesIsolatedWebData else { return }
        lastServiceRefreshAt = Date()
        Task {
            if desktop.isManaged {
                await desktop.refresh()
                applyDesktopState()
                return
            }
            let prefix = SourceInstall.labelPrefix()
            async let panel = ServiceInspector.inspect(label: prefix)
            async let tmux = ServiceInspector.inspect(label: prefix + ".tmux-server")
            panelService = await panel
            tmuxService = await tmux
            desktop.updateLegacyServices(panel: panelService, tmux: tmuxService, endpoint: endpoint.url)
        }
    }

    func requestNotificationAuthorization() {
        Task {
            _ = await NativeNotificationCenter.shared.requestAuthorization()
            refreshNotificationStatus()
        }
    }

    func refreshNotificationStatus() {
        Task {
            notificationStatus = await NativeNotificationCenter.shared.authorizationStatus()
        }
    }

    private func openNotification(_ payload: NativeNotificationPayload) {
        pendingNavigation = payload
        NSApp.activate(ignoringOtherApps: true)
        if let window = webView?.window ?? NSApp.windows.first(where: { $0.canBecomeKey && !($0 is NSPanel) }) {
            if window.isMiniaturized { window.deminiaturize(nil) }
            window.makeKeyAndOrderFront(nil)
            navigateIfNeeded()
        } else {
            openPanelWindow?()
            // When the reopened Window mounts PanelWebView and finishes loading,
            // markReady() delivers pendingNavigation; also retry next runloop if already ready.
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                if let window = self.webView?.window ?? NSApp.windows.first(where: { $0.canBecomeKey && !($0 is NSPanel) }) {
                    window.makeKeyAndOrderFront(nil)
                }
                self.navigateIfNeeded()
            }
        }
    }

    static let notificationNavigationScript = """
    const target = payload || {};
    if (window.NotificationPanel && typeof window.NotificationPanel.openNativeTarget === 'function') {
      const handled = await window.NotificationPanel.openNativeTarget(target);
      if (handled !== false) return true;
    }
    if (window.Router && typeof window.Router.go === 'function') {
      const serverId = target.serverId
        || (window.Api && typeof window.Api.activeServerId === 'function' ? window.Api.activeServerId() : null)
        || 'local';
      let sessionId = target.sessionId || '';
      let windowId = target.windowId || '';
      const paneId = target.paneId || '';
      if ((!sessionId || !windowId) && window.AppShell && typeof window.AppShell.workspace === 'function') {
        let workspace = window.AppShell.workspace(serverId);
        if (!workspace && window.MsApp && typeof window.MsApp.refreshWorkspace === 'function') {
          try { workspace = await window.MsApp.refreshWorkspace(serverId, { shared: true }); } catch (_) {}
        }
        const sessions = (workspace && Array.isArray(workspace.sessions)) ? workspace.sessions : [];
        let matchedSession = null;
        let matchedWindow = null;
        if (paneId) {
          for (const s of sessions) {
            for (const w of (s.windows || [])) {
              if ((w.panes || []).some((p) => p && p.id === paneId)) {
                matchedSession = s;
                matchedWindow = w;
                break;
              }
            }
            if (matchedWindow) break;
          }
        }
        if (!matchedWindow) {
          matchedSession = sessions.find((s) =>
            (sessionId && s.id === sessionId) || (target.session && s.name === target.session)
          ) || null;
          if (matchedSession) {
            matchedWindow = (matchedSession.windows || []).find((w) =>
              (windowId && w.id === windowId)
              || (target.windowIndex !== '' && target.windowIndex != null && String(w.index) === String(target.windowIndex))
            ) || null;
          }
        }
        if (matchedSession && matchedWindow) {
          sessionId = matchedSession.id;
          windowId = matchedWindow.id;
        }
      }
      if (sessionId && windowId) {
        if (target.id && window.NotificationPanel && typeof window.NotificationPanel.markRead === 'function') {
          window.NotificationPanel.markRead(target.id);
        }
        const params = { serverId, sessionId, windowId };
        if (paneId) params.paneId = paneId;
        window.Router.go({ name: 'terminal', params });
        if (paneId && window.Workbench && typeof window.Workbench.selectPane === 'function') {
          window.Workbench.selectPane(paneId);
        }
        return true;
      }
    }
    if (typeof navigate === 'function' && target.session && target.windowIndex) {
      navigate('terminal', {
        currentSession: target.session,
        currentWindow: target.windowIndex,
        currentPane: target.paneId || null,
      });
      return true;
    }
    return false;
    """

    private func navigateIfNeeded() {
        guard webState == .ready,
              let webView,
              let payload = pendingNavigation else { return }

        let arguments: [String: Any] = ["payload": payload.jsPayload()]
        Task { @MainActor [weak self, weak webView] in
            guard let webView else { return }
            let result = try? await webView.callAsyncJavaScript(
                Self.notificationNavigationScript,
                arguments: arguments,
                in: nil,
                contentWorld: .page
            )
            if (result as? Bool) == true, self?.pendingNavigation == payload {
                self?.pendingNavigation = nil
            }
        }
    }
}
