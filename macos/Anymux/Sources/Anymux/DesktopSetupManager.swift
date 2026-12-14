import AppKit
import Combine
import Darwin
import Foundation

struct DesktopRelayConfiguration: Decodable, Sendable {
    var enabled: Bool?
    var domain: String?
    var pagesURL: String?
    var hasToken: Bool?
}

struct DesktopConfiguration: Decodable, Sendable {
    var schemaVersion: Int?
    var port: Int?
    var listenOnLAN: Bool?
    var launchAtLogin: Bool?
    var prepareMosh: Bool?
    var username: String?
    var relay: DesktopRelayConfiguration?
    var initialized: Bool?
}

struct DesktopMoshPreparation: Decodable, Sendable {
    var result: String?
    var reason: String?
    var checkedAt: String?
}

struct DesktopRuntimeStatus: Decodable, Sendable {
    var managedInstalled: Bool?
    var runtimeAvailable: Bool?
    var legacyInstalled: Bool?
    var portAvailable: Bool?
    var endpoint: String?
    var lanEndpoint: String?
    var runtimeError: String?
    var suggestedPort: Int?
    var certificateNeedsRenewal: Bool?
    var runtimeUpdateAvailable: Bool?
    var runtimeBuildId: String?
    var bundledBuildId: String?
    var nodeVersion: String?
    var tmuxVersion: String?
    var panelState: String?
    var tmuxState: String?
    var moshPreparation: DesktopMoshPreparation?
}

struct DesktopSetupPaths: Decodable, Sendable {
    var configuration: String?
    var logs: String?
    var events: String?
    var relaySite: String?
    var tlsCertificate: String?
    var caCertificate: String?
}

struct DesktopSetupEvent: Decodable, Identifiable, Sendable {
    var id: String
    var title: String
    var status: String
    var message: String?
    var at: String?
}

struct DesktopSetupError: Decodable, Sendable {
    var code: String?
    var message: String?
    var action: String?
}

struct DesktopSetupResult: Decodable, Sendable {
    var ok: Bool
    var error: DesktopSetupError?
    var configuration: DesktopConfiguration?
    var status: DesktopRuntimeStatus?
    var paths: DesktopSetupPaths?
    var events: [DesktopSetupEvent]?
    var requiresRestart: Bool?
    var sessionToken: String?
    var message: String?
}

struct DesktopSetupRequest: Encodable, Sendable {
    struct Relay: Encodable, Sendable {
        var enabled: Bool
        var domain: String
        var pagesURL: String
        var duckdnsToken: String?
    }
    var dataDir: String
    var runtimePath: String
    var username: String?
    var password: String?
    var port: Int?
    var listenOnLAN: Bool?
    var launchAtLogin: Bool?
    var prepareMosh: Bool?
    var relay: Relay?
}

enum DesktopHelperError: LocalizedError, Sendable {
    case timedOut(command: String, timeout: TimeInterval)

    var errorDescription: String? {
        switch self {
        case let .timedOut(command, timeout):
            "内置组件执行 \(command) 超时（\(Int(timeout.rounded())) 秒）"
        }
    }
}

enum DesktopHelper {
    static func defaultTimeout(for command: String) -> TimeInterval {
        switch command {
        case "inspect": 15
        case "initialize", "repair", "prepare-mosh": 120
        default: 30
        }
    }

    private final class WatchdogGate: @unchecked Sendable {
        private let lock = NSLock()
        private var finished = false
        private var timer: DispatchSourceTimer?

        func arm(timeout: TimeInterval, onTimeout: @escaping @Sendable () -> Void) {
            let source = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .utility))
            source.schedule(deadline: .now() + timeout)
            source.setEventHandler { [weak self] in
                guard let self, self.claim() else { return }
                onTimeout()
            }
            lock.lock()
            if finished {
                lock.unlock()
                source.cancel()
                return
            }
            timer = source
            lock.unlock()
            source.resume()
        }

        func claim() -> Bool {
            lock.lock()
            let shouldProceed = !finished
            finished = true
            let activeTimer = timer
            timer = nil
            lock.unlock()
            activeTimer?.cancel()
            return shouldProceed
        }
    }

    static func run(
        command: String,
        request: DesktopSetupRequest,
        timeout: TimeInterval? = nil
    ) async throws -> DesktopSetupResult {
        let runtime = URL(fileURLWithPath: request.runtimePath, isDirectory: true)
        let node = runtime.appendingPathComponent("bin/node")
        let script = runtime.appendingPathComponent("app/scripts/desktop-runtime.mjs")
        guard FileManager.default.isExecutableFile(atPath: node.path),
              FileManager.default.fileExists(atPath: script.path) else {
            throw CocoaError(.fileNoSuchFile)
        }
        let encodedRequest = try JSONEncoder().encode(request)
        let effectiveTimeout = max(0.05, timeout ?? defaultTimeout(for: command))

        let data: Data = try await withCheckedThrowingContinuation { continuation in
            let process = Process()
            let input = Pipe()
            let output = Pipe()
            process.executableURL = node
            process.arguments = [script.path, command]
            process.standardInput = input
            process.standardOutput = output
            // The helper returns sanitized, actionable errors in JSON. Avoid
            // showing an accidental runtime stack trace or credential in UI.
            process.standardError = FileHandle.nullDevice

            do {
                try process.run()
            } catch {
                continuation.resume(throwing: error)
                return
            }

            let pid = process.processIdentifier
            let gate = WatchdogGate()
            gate.arm(timeout: effectiveTimeout) {
                if process.isRunning {
                    process.terminate()
                }
                DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 0.5) {
                    if process.isRunning {
                        _ = Darwin.kill(pid, SIGKILL)
                    }
                }
                continuation.resume(throwing: DesktopHelperError.timedOut(command: command, timeout: effectiveTimeout))
            }

            DispatchQueue.global(qos: .utility).async {
                try? input.fileHandleForWriting.write(contentsOf: encodedRequest)
                try? input.fileHandleForWriting.close()
                let stdout = output.fileHandleForReading.readDataToEndOfFile()
                process.waitUntilExit()
                guard gate.claim() else { return }
                continuation.resume(returning: stdout)
            }
        }
        return try JSONDecoder().decode(DesktopSetupResult.self, from: data)
    }
}

@MainActor
final class DesktopSetupManager: ObservableObject {
    @Published private(set) var configuration: DesktopConfiguration? {
        didSet { syncPollingTimer() }
    }
    @Published private(set) var status: DesktopRuntimeStatus?
    @Published private(set) var paths: DesktopSetupPaths?
    @Published private(set) var events: [DesktopSetupEvent] = []
    @Published private(set) var error: DesktopSetupError?
    @Published private(set) var successMessage: String?
    @Published private(set) var isBusy = false {
        didSet { syncPollingTimer() }
    }
    @Published private(set) var isChecking = true
    @Published private(set) var requiresRestart = false
    @Published private(set) var revision = 0
    @Published var isPresented = false {
        didSet { syncPollingTimer() }
    }
    @Published var selectedSection: DesktopControlSection = .overview

    let dataDirectory: URL
    let runtimeDirectory: URL
    private(set) var usesLegacyService: Bool {
        didSet { syncPollingTimer() }
    }
    let canUseLegacyService: Bool
    private var pendingSessionToken: String?
    nonisolated(unsafe) private var timer: Timer?
    private var lifecycleCancellables: Set<AnyCancellable> = []
    private(set) var isAppBackgrounded = false
    private var tick = 0
    private var inspecting = false
    private var operationGeneration = 0

    /// ~/Library/Application Support/Anymux, or the "Tmux Panel" directory of an
    /// installation made before the rename: its launchd jobs and tmux socket are
    /// named after that path (scripts/desktop-runtime.mjs), so it stays in use.
    static func defaultDataDirectory(home: URL) -> URL {
        let support = home.appendingPathComponent("Library/Application Support", isDirectory: true)
        return SourceInstall.pick(
            support.appendingPathComponent("Anymux", isDirectory: true),
            support.appendingPathComponent("Tmux Panel", isDirectory: true))
    }

    init(environment: [String: String] = ProcessInfo.processInfo.environment) {
        let home = FileManager.default.homeDirectoryForCurrentUser
        let dataOverride = SourceInstall.environmentValue("DATA_DIR", in: environment)
        let urlOverride = SourceInstall.environmentValue("URL", in: environment)
        dataDirectory = dataOverride.map { URL(fileURLWithPath: $0, isDirectory: true) }
            ?? Self.defaultDataDirectory(home: home)
        runtimeDirectory = SourceInstall.environmentValue("RUNTIME_DIR", in: environment).map { URL(fileURLWithPath: $0, isDirectory: true) }
            ?? (Bundle.main.resourceURL ?? Bundle.main.bundleURL).appendingPathComponent("runtime", isDirectory: true)
        let hasLegacyAgent = FileManager.default.fileExists(atPath: SourceInstall.launchAgentURL(home: home).path)
        let hasManagedConfiguration = FileManager.default.fileExists(atPath: dataDirectory.appendingPathComponent("settings.json").path)
        canUseLegacyService = urlOverride != nil || (dataOverride == nil && hasLegacyAgent)
        usesLegacyService = urlOverride != nil || (!hasManagedConfiguration && dataOverride == nil && hasLegacyAgent)
        if usesLegacyService { isChecking = false }
        installLifecycleObservers()
        syncPollingTimer()
        if !usesLegacyService {
            Task { await refresh() }
        }
    }

    deinit {
        timer?.invalidate()
        timer = nil
    }

    var shouldPollRefresh: Bool {
        !usesLegacyService && (isPresented || needsSetup) && !isAppBackgrounded
    }

    var isPollingActive: Bool {
        timer != nil
    }

    func setAppBackgrounded(_ backgrounded: Bool) {
        guard isAppBackgrounded != backgrounded else { return }
        isAppBackgrounded = backgrounded
        syncPollingTimer()
        if !backgrounded, shouldPollRefresh, !isBusy {
            Task { await refresh() }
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

    private func syncPollingTimer() {
        let needsTimer = isBusy || shouldPollRefresh
        if needsTimer {
            guard timer == nil else { return }
            tick = 0
            timer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
                Task { @MainActor in
                    guard let self else { return }
                    self.readEvents()
                    guard self.shouldPollRefresh else { return }
                    self.tick += 1
                    if self.tick % 5 == 0 && !self.isBusy { await self.refresh() }
                }
            }
        } else {
            timer?.invalidate()
            timer = nil
            tick = 0
        }
    }

    var isManaged: Bool { configuration?.initialized == true && !usesLegacyService }
    var needsSetup: Bool { !usesLegacyService && configuration?.initialized != true }
    var bundledRuntimeAvailable: Bool {
        FileManager.default.isExecutableFile(atPath: runtimeDirectory.appendingPathComponent("bin/node").path)
            && FileManager.default.fileExists(atPath: runtimeDirectory.appendingPathComponent("app/scripts/desktop-runtime.mjs").path)
    }
    var endpoint: PanelEndpoint? {
        guard isManaged, let raw = status?.endpoint, let url = PanelEndpointResolver.normalizedURL(raw) else { return nil }
        let pin = paths?.tlsCertificate.flatMap { PanelEndpointResolver.loadCertificateDER(at: $0) }
        return PanelEndpoint(url: url, pinnedCertificateDER: pin, certificatePath: paths?.tlsCertificate)
    }

    func takeSessionToken() -> String? {
        defer { pendingSessionToken = nil }
        return pendingSessionToken
    }

    func updateLegacyServices(panel: ServiceState, tmux: ServiceState, endpoint: URL) {
        guard usesLegacyService else { return }
        var value = status ?? DesktopRuntimeStatus()
        value.panelState = panel.rawValue
        value.tmuxState = tmux.rawValue
        value.endpoint = endpoint.absoluteString
        status = value
    }

    func request() -> DesktopSetupRequest {
        DesktopSetupRequest(dataDir: dataDirectory.path, runtimePath: runtimeDirectory.path)
    }

    func chooseIndependentWorkspace() {
        usesLegacyService = false
        configuration = nil
        events = []
        error = nil
        successMessage = nil
        isPresented = false
        revision += 1
        Task { await refresh() }
    }

    func useExistingWorkspace() {
        guard canUseLegacyService, !isBusy else { return }
        usesLegacyService = true
        error = nil
        revision += 1
    }

    func refresh() async {
        guard !inspecting, !isBusy else { return }
        guard bundledRuntimeAvailable else {
            isChecking = false
            if !usesLegacyService {
                error = DesktopSetupError(code: "RUNTIME_MISSING", message: "这个安装包没有包含运行组件。请下载与你的 Mac 芯片匹配的完整版客户端。", action: "打开 GitHub 下载页，选择 Apple Silicon 或 Intel 安装包。")
            }
            return
        }
        inspecting = true
        let generation = operationGeneration
        defer { inspecting = false; isChecking = false }
        do {
            let result = try await DesktopHelper.run(command: "inspect", request: request())
            guard generation == operationGeneration, !isBusy else { return }
            apply(result, showError: false)
        }
        catch { if !usesLegacyService { self.error = helperError(error) } }
    }

    @discardableResult
    func perform(_ command: String, request: DesktopSetupRequest? = nil) async -> Bool {
        guard !isBusy else { return false }
        isBusy = true
        operationGeneration += 1
        error = nil
        successMessage = nil
        if command == "initialize" { events = [] }
        defer { isBusy = false; isChecking = false }
        do {
            let result = try await DesktopHelper.run(command: command, request: request ?? self.request())
            apply(result, showError: true)
            if result.ok {
                let messages = ["save": "设置已保存。", "start": "面板服务已启动。", "stop": "面板服务已停止，tmux 会话仍保留。", "restart": "面板服务已重启。", "repair": "内置组件已更新或修复。", "update-dns": "当前地址已更新到 DuckDNS。", "export-relay": "引导网页已导出。"]
                successMessage = result.message ?? messages[command]
            }
            readEvents()
            return result.ok
        } catch {
            self.error = helperError(error)
            return false
        }
    }

    func present(_ section: DesktopControlSection = .overview) {
        selectedSection = section
        isPresented = true
        Task { await refresh() }
    }

    func openPath(_ path: String?) {
        guard let path else { return }
        NSWorkspace.shared.open(URL(fileURLWithPath: path))
    }

    func copyDiagnostics() {
        let rows = [
            "Anymux \(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "development")",
            "macOS \(ProcessInfo.processInfo.operatingSystemVersionString)",
            "安装方式: \(usesLegacyService ? "现有服务" : "客户端管理")",
            "地址: \(diagnosticEndpoint())",
            "Node: \(status?.nodeVersion ?? "未检测")",
            "tmux: \(status?.tmuxVersion ?? "未检测")",
            "面板: \(status?.panelState ?? "未检测") / tmux: \(status?.tmuxState ?? "未检测")",
            "错误: \(error?.code ?? "无") \(error?.message ?? "")",
        ]
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(rows.joined(separator: "\n"), forType: .string)
    }

    private func diagnosticEndpoint() -> String {
        guard let raw = status?.endpoint, var url = URLComponents(string: raw) else { return "未初始化" }
        url.user = nil; url.password = nil; url.query = nil; url.fragment = nil
        return url.string ?? "未初始化"
    }

    private func apply(_ result: DesktopSetupResult, showError: Bool) {
        if let configuration = result.configuration { self.configuration = configuration }
        if var status = result.status {
            if usesLegacyService {
                status.panelState = self.status?.panelState ?? "checking"
                status.tmuxState = self.status?.tmuxState ?? "checking"
                status.endpoint = self.status?.endpoint
            }
            self.status = status
        }
        if var paths = result.paths {
            if usesLegacyService {
                paths.logs = SourceInstall.logsURL().path
                paths.tlsCertificate = nil
                paths.caCertificate = nil
                paths.relaySite = nil
            }
            self.paths = paths
        }
        if let events = result.events { self.events = Self.latestEvents(events) }
        if let requiresRestart = result.requiresRestart { self.requiresRestart = requiresRestart }
        if let token = result.sessionToken { pendingSessionToken = token }
        if showError || !result.ok { error = result.ok ? nil : result.error }
        if result.status?.runtimeAvailable == false, let reason = result.status?.runtimeError {
            error = DesktopSetupError(code: "RUNTIME_UNAVAILABLE", message: "内置组件未通过检查。", action: reason)
        }
        revision += 1
    }

    private func readEvents() {
        guard isBusy else { return }
        let url = paths?.events.map { URL(fileURLWithPath: $0) }
            ?? dataDirectory.appendingPathComponent("setup-events.jsonl")
        guard let data = try? Data(contentsOf: url), data.count < 2_000_000,
              let text = String(data: data, encoding: .utf8) else { return }
        events = Self.latestEvents(text.split(separator: "\n").compactMap {
            try? JSONDecoder().decode(DesktopSetupEvent.self, from: Data($0.utf8))
        })
    }

    static func latestEvents(_ records: [DesktopSetupEvent]) -> [DesktopSetupEvent] {
        var ordered: [DesktopSetupEvent] = []
        for event in records {
            if let index = ordered.firstIndex(where: { $0.id == event.id }) { ordered[index] = event }
            else { ordered.append(event) }
        }
        return ordered
    }

    private func helperError(_ error: Error) -> DesktopSetupError {
        DesktopSetupError(code: "HELPER_UNAVAILABLE", message: "无法读取内置组件的运行结果。", action: "请检查安装包是否完整、芯片版本是否匹配，然后重试。错误：\(error.localizedDescription)")
    }
}

enum DesktopControlSection: String, CaseIterable, Identifiable {
    case overview = "运行状态"
    case settings = "基础设置"
    case permissions = "系统权限"
    case remote = "手机与远程访问"
    case help = "使用帮助"
    var id: String { rawValue }
    var symbol: String {
        switch self {
        case .overview: "waveform.path.ecg"
        case .settings: "slider.horizontal.3"
        case .permissions: "hand.raised.fill"
        case .remote: "iphone.and.arrow.forward"
        case .help: "questionmark.circle"
        }
    }
}
