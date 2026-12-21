import AppKit
import CoreImage.CIFilterBuiltins
import CryptoKit
import SwiftUI
import UniformTypeIdentifiers

enum DesktopRemotePairing {
    static func caFingerprint(atPath path: String?) -> String? {
        guard let path, !path.isEmpty,
              let der = PanelEndpointResolver.loadCertificateDER(at: path),
              !der.isEmpty else {
            return nil
        }
        return SHA256.hash(data: der)
            .map { String(format: "%02X", $0) }
            .joined(separator: ":")
    }

    static func normalizedRelayURL(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              var components = URLComponents(string: trimmed),
              components.scheme?.lowercased() == "https",
              let host = components.host, !host.isEmpty,
              components.user == nil,
              components.password == nil,
              components.query == nil,
              components.fragment == nil else {
            return nil
        }
        if components.path.isEmpty {
            components.path = "/"
        } else if !components.path.hasSuffix("/") {
            components.path += "/"
        }
        return components.url?.absoluteString
    }

    static func isValidOptionalRelayURL(_ raw: String) -> Bool {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty || normalizedRelayURL(trimmed) != nil
    }

    static func pairingURI(
        lanEndpoint: String?,
        port: Int?,
        duckdnsDomain: String?,
        caFingerprint: String?,
        allowCidrs: [String] = []
    ) -> String? {
        guard let rawEndpoint = lanEndpoint?.trimmingCharacters(in: .whitespacesAndNewlines),
              !rawEndpoint.isEmpty,
              let parsed = URLComponents(string: rawEndpoint),
              let host = parsed.host, !host.isEmpty else {
            return nil
        }
        let resolvedPort = parsed.port ?? port ?? (parsed.scheme?.lowercased() == "https" ? 443 : 80)
        guard (1...65535).contains(resolvedPort) else { return nil }

        var components = URLComponents()
        components.scheme = "anymux"
        components.host = "connect"
        var items = [
            URLQueryItem(name: "ip", value: host),
            URLQueryItem(name: "port", value: String(resolvedPort)),
        ]
        if let rawDomain = duckdnsDomain?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           !rawDomain.isEmpty {
            let normalizedDomain = rawDomain
                .replacingOccurrences(of: #"\.duckdns\.org\.?$"#, with: "", options: .regularExpression)
            if !normalizedDomain.isEmpty {
                items.append(URLQueryItem(name: "dns", value: normalizedDomain))
            }
        }
        if let fp = caFingerprint?.trimmingCharacters(in: .whitespacesAndNewlines), !fp.isEmpty {
            items.append(URLQueryItem(name: "fp", value: fp))
        }
        let cleanedCidrs = allowCidrs
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        if !cleanedCidrs.isEmpty {
            items.append(URLQueryItem(name: "allow", value: cleanedCidrs.joined(separator: ",")))
        }
        components.queryItems = items
        return components.url?.absoluteString
    }
}

private enum SetupStyle {
    static let accent = Color.accentColor
    static let line = Color.primary.opacity(0.1)
    static let surface = Color(nsColor: .controlBackgroundColor)
}

struct DesktopWelcomeView: View {
    @ObservedObject var setup: DesktopSetupManager
    @ObservedObject var permissions: MacPermissionsManager
    @State private var username = "admin"
    @State private var password = ""
    @State private var confirmation = ""
    @State private var port = "17681"
    @State private var launchAtLogin = true
    @State private var prepareMosh = true
    @State private var showAdvanced = false

    private var valid: Bool {
        !username.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && password.count >= 8
            && password == confirmation && Int(port).map { (1024...65535).contains($0) } == true
    }

    var body: some View {
        HStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 28) {
                Image(nsImage: NSApplication.shared.applicationIconImage)
                    .resizable().frame(width: 76, height: 76)
                Text("Anymux 本机工作台")
                    .font(.system(size: 26, weight: .semibold))
                VStack(alignment: .leading, spacing: 16) {
                    step("person.crop.circle", "设置登录账号", "本机工作台访问凭据")
                    step("shippingbox", "准备内置组件", "Node、tmux 与服务端")
                    step("checkmark.circle", "启动服务", "完成后自动进入")
                }
                Spacer(minLength: 16)
            }
            .padding(36).frame(width: 280, alignment: .leading)
            .background(.ultraThinMaterial)
            Divider()
            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    Text(setup.isBusy ? "正在准备工作台" : "初始化工作台")
                        .font(.system(size: 26, weight: .semibold))
                    if let error = setup.error { SetupErrorView(error: error, setup: setup) }
                    if setup.isBusy || !setup.events.isEmpty { SetupProgressView(setup: setup) }
                    if !setup.isBusy {
                        VStack(alignment: .leading, spacing: 16) {
                            setupField("登录账号") { TextField("例如 admin", text: $username) }
                            setupField("登录密码") { SecureField("至少 8 个字符", text: $password) }
                            setupField("再次输入密码") { SecureField("确认密码", text: $confirmation) }
                            if !confirmation.isEmpty && confirmation != password {
                                Label("两次输入的密码不一致", systemImage: "exclamationmark.circle")
                                    .font(.caption).foregroundStyle(.red)
                            }
                            Toggle("登录 Mac 后自动保持工作台可用", isOn: $launchAtLogin)
                            Toggle("同时准备 Mosh（可选）", isOn: $prepareMosh)
                            DisclosureGroup("高级选项", isExpanded: $showAdvanced) {
                                setupField("本机端口") { TextField("17681", text: $port).frame(width: 140) }
                                    .padding(.top, 12)
                            }
                        }
                        .textFieldStyle(.roundedBorder)
                    }
                    WelcomePermissionsCard(permissions: permissions)
                    HStack(spacing: 12) {
                        Button(setup.isBusy ? "正在初始化…" : setup.events.isEmpty ? "初始化工作台" : "重新初始化") {
                            var request = setup.request()
                            request.username = username.trimmingCharacters(in: .whitespacesAndNewlines)
                            request.password = password
                            request.port = Int(port)
                            request.listenOnLAN = false
                            request.launchAtLogin = launchAtLogin
                            request.prepareMosh = prepareMosh
                            Task {
                                if await setup.perform("initialize", request: request) {
                                    password = ""; confirmation = ""
                                }
                            }
                        }
                        .buttonStyle(.borderedProminent).controlSize(.large)
                        .disabled(!valid || setup.isBusy || !setup.bundledRuntimeAvailable || setup.status?.runtimeAvailable == false)
                        if setup.isBusy { ProgressView().controlSize(.small) }
                        Button("使用帮助") { setup.present(.help) }.buttonStyle(.link)
                    }
                    if setup.canUseLegacyService && !setup.isBusy && setup.configuration?.initialized != true {
                        Button("继续使用已有服务") { setup.useExistingWorkspace() }.buttonStyle(.link)
                    }
                }
                .frame(maxWidth: 570, alignment: .leading).padding(40)
            }
        }
        .background(Color(nsColor: .windowBackgroundColor))
        .onAppear {
            username = setup.configuration?.username ?? "admin"
            port = String(setup.configuration?.initialized == true ? (setup.configuration?.port ?? 17681) : (setup.status?.suggestedPort ?? setup.configuration?.port ?? 17681))
            launchAtLogin = setup.configuration?.launchAtLogin ?? true
            prepareMosh = setup.configuration?.prepareMosh ?? true
        }
    }

    private func step(_ symbol: String, _ title: String, _ detail: String) -> some View {
        HStack(alignment: .top, spacing: 14) {
            Image(systemName: symbol).font(.system(size: 20)).foregroundStyle(SetupStyle.accent).frame(width: 26)
            VStack(alignment: .leading, spacing: 4) {
                Text(title).font(.system(size: 14, weight: .medium))
                Text(detail).font(.system(size: 12)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}

struct DesktopControlCenter: View {
    @ObservedObject var setup: DesktopSetupManager
    @ObservedObject var permissions: MacPermissionsManager
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        HStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 8) {
                Text("Anymux").font(.system(size: 18, weight: .semibold)).padding(.bottom, 20)
                ForEach(DesktopControlSection.allCases) { section in
                    Button { setup.selectedSection = section } label: {
                        Label(section.rawValue, systemImage: section.symbol)
                            .frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 9).padding(.horizontal, 10)
                            .background(setup.selectedSection == section ? SetupStyle.accent.opacity(0.13) : .clear, in: RoundedRectangle(cornerRadius: 8))
                    }
                    .buttonStyle(.plain).foregroundStyle(setup.selectedSection == section ? SetupStyle.accent : .primary)
                }
                Spacer()
                Label(setup.usesLegacyService ? "正在沿用现有服务" : "由客户端管理", systemImage: "desktopcomputer")
                    .font(.caption).foregroundStyle(.secondary)
            }
            .padding(24).frame(width: 225).background(.ultraThinMaterial)
            Divider()
            VStack(spacing: 0) {
                HStack {
                    Text(setup.selectedSection.rawValue).font(.system(size: 23, weight: .semibold))
                    Spacer()
                    if setup.isBusy { ProgressView().controlSize(.small) }
                    Button("完成") { dismiss() }.disabled(setup.isBusy)
                }
                .padding(24)
                Divider()
                ScrollView {
                    VStack(alignment: .leading, spacing: 22) {
                        if let error = setup.error { SetupErrorView(error: error, setup: setup) }
                        if let message = setup.successMessage, setup.error == nil {
                            Label(message, systemImage: "checkmark.circle.fill").foregroundStyle(.green).font(.callout)
                        }
                        switch setup.selectedSection {
                        case .overview: DesktopOverviewView(setup: setup)
                        case .settings: DesktopSettingsView(setup: setup)
                        case .permissions: DesktopPermissionsView(permissions: permissions)
                        case .remote: DesktopRemoteView(setup: setup)
                        case .help: DesktopHelpView(setup: setup)
                        }
                    }
                    .frame(maxWidth: 680, alignment: .leading).padding(24)
                }
            }
        }
        .frame(minWidth: 840, idealWidth: 960, minHeight: 590, idealHeight: 700)
        .background(Color(nsColor: .windowBackgroundColor))
        .interactiveDismissDisabled(setup.isBusy)
    }
}

private struct DesktopOverviewView: View {
    @ObservedObject var setup: DesktopSetupManager
    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            if setup.usesLegacyService {
                HStack {
                    Text("正在沿用已有服务").font(.title3.weight(.semibold))
                    Spacer()
                    Button("创建独立管理的工作台") { setup.chooseIndependentWorkspace() }
                }
            }
            VStack(spacing: 0) {
                component("内置 Node", value: setup.status?.nodeVersion ?? (setup.bundledRuntimeAvailable ? "已包含" : "未包含"), running: setup.bundledRuntimeAvailable)
                component("内置 tmux", value: setup.status?.tmuxVersion ?? "等待检查", running: setup.status?.tmuxVersion != nil)
                component("面板服务", value: stateLabel(setup.status?.panelState), running: setup.status?.panelState == "running")
                component("会话守护", value: stateLabel(setup.status?.tmuxState), running: setup.status?.tmuxState == "running")
                component("上次 Mosh 准备", value: moshPreparationLabel, running: setup.status?.moshPreparation?.result == "ready")
            }
            .padding(.horizontal, 16).background(SetupStyle.surface, in: RoundedRectangle(cornerRadius: 14))
            if let endpoint = setup.status?.endpoint {
                LabeledContent("本机地址") { Text(endpoint).font(.system(.body, design: .monospaced)).textSelection(.enabled) }
            }
            if setup.requiresRestart {
                Label(setup.status?.certificateNeedsRenewal == true ? "网络地址已变化，重启面板以更新连接证书。现有 tmux 会话会保留。" : "新配置已保存，重启面板服务后生效。现有 tmux 会话会保留。", systemImage: "arrow.clockwise.circle")
                    .foregroundStyle(.orange).font(.callout)
            }
            HStack {
                Button("重新检查") { Task { await setup.refresh() } }
                Button("查看日志") { setup.openPath(setup.paths?.logs) }.disabled(setup.paths?.logs == nil)
                Button("复制诊断摘要") { setup.copyDiagnostics() }
            }
            .disabled(setup.isBusy)
            if setup.isManaged {
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        Text("可选 Mosh 组件").font(.headline)
                        Spacer()
                        Button(setup.status?.moshPreparation?.result == "ready" ? "重新检查 Mosh 组件" : "准备 Mosh 组件") {
                            Task { await setup.perform("prepare-mosh") }
                        }.disabled(setup.isBusy)
                    }
                    Text(moshPreparationHint)
                        .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    if setup.status?.moshPreparation?.reason == "homebrew_missing" {
                        Link("查看 Homebrew 安装说明", destination: URL(string: "https://brew.sh")!)
                    }
                }
                Divider()
                HStack {
                    Button("启动面板") { Task { await setup.perform("start") } }
                    Button("重启面板") { Task { await setup.perform("restart") } }
                    Button("停止面板") { Task { await setup.perform("stop") } }
                }
                .disabled(setup.isBusy)
                Divider()
                HStack {
                    VStack(alignment: .leading, spacing: 5) {
                        Text(setup.status?.runtimeUpdateAvailable == true ? "有可用的内置组件更新" : "内置组件维护").font(.headline)
                        if let build = setup.status?.runtimeBuildId { Text("当前版本：\(build)").font(.caption).foregroundStyle(.secondary).textSelection(.enabled) }
                    }
                    Spacer()
                    Button("更新/修复内置组件") { Task { await setup.perform("repair") } }.disabled(setup.isBusy)
                }
            }
            if !setup.usesLegacyService && !setup.events.isEmpty { SetupProgressView(setup: setup) }
            if let logs = setup.paths?.logs {
                DisclosureGroup("查看最近日志") { DesktopLogPreview(directory: logs).padding(.top, 12) }
            }
        }
    }

    private var moshPreparationLabel: String {
        switch setup.status?.moshPreparation?.result {
        case "ready": return "已完成"
        case "skipped": return "已跳过"
        case "maintenance_required": return "需要维护"
        case "needs_password": return "需要安装权限"
        case "unsupported": return "当前环境未就绪"
        case "failed": return "未完成"
        default: return "尚未准备"
        }
    }

    private var moshPreparationHint: String {
        let previous = setup.status?.moshPreparation
        if previous?.reason == "homebrew_missing" { return "未找到 Homebrew。可先按官方说明安装，再回来准备 Mosh；无需为此重新初始化工作台。" }
        if previous?.reason == "component_helper_missing" { return "当前客户端缺少 Mosh 准备脚本，请更新客户端安装包后重试。" }
        switch previous?.result {
        case "ready": return "上次已成功准备组件；这不代表当前网络已经支持 Mosh。"
        case "skipped": return "上次选择跳过 Mosh，工作台仍可使用 SSH。需要时可在此单独准备。"
        case "maintenance_required": return "安装计划涉及已有组件或安装环境维护。请先处理环境，再重新检查；不会自动升级共享运行组件。"
        case "needs_password": return "当前账户缺少安装权限。请在具备权限的环境处理后重试，工作台登录密码不能用作系统提权密码。"
        case "unsupported", "failed": return "上次未能完成组件准备。请检查网络与包管理器后重试，核心工作台仍可使用。"
        default: return "通过系统包管理器检查并安装缺少的组件，核心工作台与 SSH 可继续使用。"
        }
    }

    private func component(_ title: String, value: String, running: Bool) -> some View {
        HStack {
            Image(systemName: running ? "checkmark.circle.fill" : "circle").foregroundStyle(running ? .green : .secondary)
            Text(title)
            Spacer()
            Text(value).foregroundStyle(.secondary).textSelection(.enabled)
        }
        .padding(.vertical, 15).overlay(alignment: .bottom) { Rectangle().fill(SetupStyle.line).frame(height: 1) }
    }

    private func stateLabel(_ raw: String?) -> String {
        switch raw {
        case "running", "active": "运行中"
        case "stopped", "not-installed", "unloaded": "未运行"
        case "checking": "检查中"
        default: setup.usesLegacyService ? "由原安装管理" : "等待检查"
        }
    }
}

private struct DesktopSettingsView: View {
    @ObservedObject var setup: DesktopSetupManager
    @State private var username = "admin"
    @State private var password = ""
    @State private var port = "17681"
    @State private var listenOnLAN = false
    @State private var launchAtLogin = true
    @State private var importedRelay: DesktopSetupRequest.Relay?
    @State private var fileMessage: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            if setup.usesLegacyService {
                Text("当前沿用已有服务，配置由原安装管理。")
                    .foregroundStyle(.secondary)
                HStack {
                    Button("打开原配置目录") { setup.openPath(SourceInstall.configURL().path) }
                    Button("创建独立管理的工作台") { setup.chooseIndependentWorkspace() }
                }
            } else if !setup.isManaged {
                Text("完成首次初始化后可管理设置。")
            } else {
                setupField("登录账号") { TextField("账号", text: $username) }
                setupField("更改密码") { SecureField("留空则保留当前密码", text: $password) }
                setupField("面板端口") { TextField("17681", text: $port).frame(width: 140) }
                Toggle("登录 Mac 后自动启动服务", isOn: $launchAtLogin)
                Toggle("允许同一网络的手机或其他电脑连接", isOn: $listenOnLAN)
                if listenOnLAN {
                    Text("局域网设备需安装本机 CA 证书并使用账号登录。")
                        .font(.caption).foregroundStyle(.secondary)
                }
                Button("保存设置") {
                    var request = setup.request()
                    request.username = username
                    request.password = password.isEmpty ? nil : password
                    request.port = Int(port)
                    request.listenOnLAN = listenOnLAN
                    request.launchAtLogin = launchAtLogin
                    request.relay = importedRelay
                    Task { if await setup.perform("save", request: request) { password = "" } }
                }
                .buttonStyle(.borderedProminent)
                .disabled(setup.isBusy || username.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || Int(port).map { (1024...65535).contains($0) } != true || (!password.isEmpty && password.count < 8))
                if setup.requiresRestart {
                    HStack {
                        Text("设置已保存，等待重启面板服务。").foregroundStyle(.secondary)
                        Button("应用并重启面板") { Task { await setup.perform("restart") } }.disabled(setup.isBusy)
                    }
                }
                HStack {
                    Button("导入无凭据配置") { importConfiguration() }
                    Button("导出无凭据配置") { exportConfiguration() }
                }.disabled(setup.isBusy)
                if let fileMessage { Text(fileMessage).font(.caption).foregroundStyle(.secondary).textSelection(.enabled) }
            }
        }
        .textFieldStyle(.roundedBorder)
        .onAppear { load() }
    }

    private func load() {
        username = setup.configuration?.username ?? "admin"
        port = String(setup.configuration?.port ?? 17681)
        listenOnLAN = setup.configuration?.listenOnLAN ?? false
        launchAtLogin = setup.configuration?.launchAtLogin ?? true
    }

    private func exportConfiguration() {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = "Anymux-settings.json"
        guard panel.runModal() == .OK, let url = panel.url else { return }
        let safe: [String: Any] = [
            "schemaVersion": 1, "port": Int(port) ?? 17681, "listenOnLAN": listenOnLAN,
            "launchAtLogin": launchAtLogin, "username": username,
            "relay": ["enabled": setup.configuration?.relay?.enabled ?? false,
                      "domain": setup.configuration?.relay?.domain ?? "",
                      "pagesURL": setup.configuration?.relay?.pagesURL ?? ""],
        ]
        do { try JSONSerialization.data(withJSONObject: safe, options: [.prettyPrinted, .sortedKeys]).write(to: url, options: .atomic) }
        catch { fileMessage = "无法保存配置：" + error.localizedDescription }
    }

    private func importConfiguration() {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.json]
        panel.allowsMultipleSelection = false
        guard panel.runModal() == .OK, let url = panel.url else { return }
        do {
            let data = try Data(contentsOf: url)
            guard data.count < 1_000_000 else { fileMessage = "配置文件过大，请选择客户端导出的设置文件。"; return }
            let value = try JSONDecoder().decode(DesktopConfiguration.self, from: data)
            guard let importedPort = value.port, (1024...65535).contains(importedPort) else {
                fileMessage = "配置中的端口无效，请选择客户端导出的设置文件。"; return
            }
            username = value.username ?? username
            port = String(importedPort)
            listenOnLAN = value.listenOnLAN ?? listenOnLAN
            launchAtLogin = value.launchAtLogin ?? launchAtLogin
            if let relay = value.relay {
                importedRelay = DesktopSetupRequest.Relay(enabled: relay.enabled ?? false, domain: relay.domain ?? "", pagesURL: relay.pagesURL ?? "", duckdnsToken: nil)
            }
            fileMessage = "已读入配置，检查后点击“保存设置”应用。密码和 DNS Token 不会导入。" + (importedRelay?.enabled == true ? "远程入口：\(importedRelay?.pagesURL ?? "")" : "")
        } catch { fileMessage = "无法读取配置：" + error.localizedDescription }
    }
}

private enum DesktopQRMode: String, CaseIterable, Identifiable {
    case pairing = "Android 配对码"
    case direct = "HTTPS 地址"
    var id: String { rawValue }
}

private struct DesktopRemoteView: View {
    @ObservedObject var setup: DesktopSetupManager
    @State private var enabled = false
    @State private var domain = ""
    @State private var pagesURL = ""
    @State private var token = ""
    @State private var qrMode: DesktopQRMode = .pairing
    @State private var certificateError: String?

    private var caFingerprint: String? {
        DesktopRemotePairing.caFingerprint(atPath: setup.paths?.caCertificate)
    }

    private var isLANReady: Bool {
        setup.configuration?.listenOnLAN == true && !setup.requiresRestart && setup.status?.panelState == "running"
    }

    private var pairingURI: String? {
        guard isLANReady else { return nil }
        let dns = setup.configuration?.relay?.enabled == true ? setup.configuration?.relay?.domain : nil
        return DesktopRemotePairing.pairingURI(
            lanEndpoint: setup.status?.lanEndpoint,
            port: setup.configuration?.port,
            duckdnsDomain: dns,
            caFingerprint: caFingerprint
        )
    }

    private var directHTTPSURL: String? {
        guard isLANReady else { return nil }
        if setup.configuration?.relay?.enabled == true,
           let page = setup.configuration?.relay?.pagesURL,
           let normalized = DesktopRemotePairing.normalizedRelayURL(page) {
            return normalized
        }
        return setup.status?.lanEndpoint
    }

    private var activeQRPayload: String? {
        switch qrMode {
        case .pairing: pairingURI ?? directHTTPSURL
        case .direct: directHTTPSURL ?? pairingURI
        }
    }

    private var relayURLValid: Bool {
        !enabled || DesktopRemotePairing.isValidOptionalRelayURL(pagesURL)
    }

    private var connectionHint: String {
        if setup.configuration?.listenOnLAN != true { return "先在基础设置开启局域网访问，保存并应用后再生成配对码。" }
        if setup.requiresRestart { return "先应用并重启面板，再生成配对码。" }
        if setup.status?.panelState != "running" { return "启动面板服务后，才能生成当前可用的配对码。" }
        return "没有可用的局域网地址，请连接 Wi-Fi 或有线网络后重新检查。"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 22) {
            VStack(alignment: .leading, spacing: 6) {
                Text("手机与漫游接入").font(.title3.weight(.semibold))
                Text("Android 客户端内置离线跳转页，无外网也可扫码直连；浏览器访问和分步自检同样可在网页端「设置 → 手机与漫游」完成。")
                    .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            if let payload = activeQRPayload {
                VStack(alignment: .leading, spacing: 12) {
                    if pairingURI != nil && directHTTPSURL != nil {
                        Picker("二维码模式", selection: $qrMode) {
                            ForEach(DesktopQRMode.allCases) { mode in
                                Text(mode.rawValue).tag(mode)
                            }
                        }
                        .pickerStyle(.segmented)
                        .labelsHidden()
                        .frame(maxWidth: 260)
                    }
                    HStack(alignment: .top, spacing: 18) {
                        if let image = qrImage(payload) {
                            Image(nsImage: image)
                                .interpolation(.none)
                                .resizable()
                                .frame(width: 136, height: 136)
                                .padding(10)
                                .background(.white, in: RoundedRectangle(cornerRadius: 12))
                                .accessibilityLabel(qrMode == .pairing ? "Android 客户端配对二维码" : "HTTPS 连接二维码")
                        }
                        VStack(alignment: .leading, spacing: 8) {
                            Text(qrMode == .pairing && pairingURI != nil ? "Android 客户端扫码配对（不含密码或 Token）" : "浏览器或直连地址")
                                .font(.headline)
                            Text(payload)
                                .font(.system(.caption, design: .monospaced))
                                .textSelection(.enabled)
                                .fixedSize(horizontal: false, vertical: true)
                            if let fp = caFingerprint {
                                Text("CA SHA-256: \(fp)")
                                    .font(.system(.caption2, design: .monospaced))
                                    .foregroundStyle(.secondary)
                                    .textSelection(.enabled)
                            }
                            Button("复制") {
                                NSPasteboard.general.clearContents()
                                NSPasteboard.general.setString(payload, forType: .string)
                            }
                            .controlSize(.small)
                        }
                    }
                }
            } else if setup.isManaged {
                Label(connectionHint, systemImage: "info.circle")
                    .font(.callout).foregroundStyle(.secondary)
            }
            if let certificateError { Text(certificateError).foregroundStyle(.red).font(.callout) }
            Divider()
            guideStep("1", title: "局域网与 CA 证书", detail: "在基础设置开启局域网访问，需要浏览器信任或未内置 CA 时导出并安装 CA 证书。") {
                HStack {
                    Button("去基础设置") { setup.selectedSection = .settings }
                    Button("导出手机 CA 证书") { exportCertificate() }.disabled(setup.paths?.caCertificate == nil)
                    Link("Android 证书说明", destination: URL(string: "https://support.google.com/pixelphone/answer/2844832")!)
                }
            }
            guideStep("2", title: "动态域名与静态跳转页（可选）", detail: "IP 变化时由内置服务自动同步 DuckDNS 并热重载证书；静态跳转页支持任意 HTTPS 域名（自定义域名或 GitHub Pages），Android 客户端可不配置。") {
                Link("打开 DuckDNS", destination: URL(string: "https://www.duckdns.org/")!)
            }
            if setup.isManaged {
                Toggle("启用漫游配置", isOn: $enabled)
                if enabled {
                    VStack(alignment: .leading, spacing: 14) {
                        setupField("DuckDNS 子域名（可选）") { TextField("例如 my-workbench，不含 .duckdns.org", text: $domain) }
                        setupField("DuckDNS Token（可选）") { SecureField(setup.configuration?.relay?.hasToken == true ? "已保存，留空则保留" : "从 DuckDNS 账户页复制", text: $token) }
                        setupField("跳转页 HTTPS 地址（可选，支持自定义域名或 GitHub Pages）") {
                            TextField("https://relay.example.com/ 或 https://用户名.github.io/仓库/", text: $pagesURL)
                        }
                        if !relayURLValid {
                            Label("请填写完整的 HTTPS 地址，不包含账号、查询参数或片段。", systemImage: "exclamationmark.circle")
                                .font(.caption).foregroundStyle(.red)
                        }
                    }
                    .textFieldStyle(.roundedBorder)
                }
                HStack {
                    Button("保存远程访问设置") {
                        var request = setup.request()
                        let normalizedPages = DesktopRemotePairing.normalizedRelayURL(pagesURL) ?? pagesURL.trimmingCharacters(in: .whitespacesAndNewlines)
                        request.relay = DesktopSetupRequest.Relay(enabled: enabled, domain: domain, pagesURL: normalizedPages, duckdnsToken: token.isEmpty ? nil : token)
                        Task { if await setup.perform("save", request: request) { token = "" } }
                    }
                    .disabled(!relayURLValid)
                    Button("更新 DNS 地址") { Task { await setup.perform("update-dns") } }.disabled(setup.configuration?.relay?.enabled != true)
                }
                .disabled(setup.isBusy)
            } else {
                Text("当前服务可在网页端「设置 → 手机与漫游」中分步配置。")
                    .font(.callout).foregroundStyle(.secondary)
            }
            guideStep("3", title: "导出静态跳转页（仅手机浏览器需要）", detail: "Android 客户端已内置离线跳转页，可跳过此步。如需给手机浏览器使用，导出后部署到任意 HTTPS 静态站点（建议独立子域，避免与其他站点共享同源存储）。") {
                if setup.isManaged {
                    HStack {
                        Button("导出引导网页") { Task { if await setup.perform("export-relay") { setup.openPath(setup.paths?.relaySite) } } }.disabled(setup.isBusy)
                        Button("打开导出目录") { setup.openPath(setup.paths?.relaySite) }.disabled(setup.paths?.relaySite == nil)
                    }
                }
            }
        }
        .onAppear {
            enabled = setup.configuration?.relay?.enabled ?? false
            domain = setup.configuration?.relay?.domain ?? ""
            pagesURL = setup.configuration?.relay?.pagesURL ?? ""
        }
    }

    private func guideStep<Content: View>(_ number: String, title: String, detail: String, @ViewBuilder content: () -> Content) -> some View {
        HStack(alignment: .top, spacing: 14) {
            Text(number).font(.system(size: 12, weight: .semibold)).frame(width: 24, height: 24)
                .background(SetupStyle.accent.opacity(0.1), in: Circle()).foregroundStyle(SetupStyle.accent)
            VStack(alignment: .leading, spacing: 10) {
                Text(title).font(.headline)
                Text(detail).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                content()
            }
        }
    }

    private func qrImage(_ text: String) -> NSImage? {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(text.utf8)
        guard let image = filter.outputImage,
              let cgImage = CIContext().createCGImage(image, from: image.extent) else { return nil }
        return NSImage(cgImage: cgImage, size: NSSize(width: image.extent.width, height: image.extent.height))
    }

    private func exportCertificate() {
        guard let path = setup.paths?.caCertificate else { return }
        let panel = NSSavePanel()
        panel.nameFieldStringValue = "Anymux-CA.crt"
        guard panel.runModal() == .OK, let destination = panel.url else { return }
        do { try Data(contentsOf: URL(fileURLWithPath: path)).write(to: destination, options: .atomic) }
        catch { certificateError = "无法导出手机证书：" + error.localizedDescription }
    }
}

private struct DesktopHelpView: View {
    @ObservedObject var setup: DesktopSetupManager
    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            help("下载后无法打开", "请把客户端移到“应用程序”，下载与你的 Mac 芯片匹配的安装包。未公证的开发预览包可能需要先确认 GitHub 发布来源，再到系统设置的“隐私与安全性”选择“仍要打开”。无需关闭系统安全机制；正式签名与公证状态以发布说明为准。")
            help("初始化显示端口被占用", "换一个端口再重试。客户端不会关闭占用端口的其他应用，也不会替换已有服务。")
            help("第一次进入没有会话", "这是正常状态。在工作台里新建会话和窗口，就可以开始输入命令；客户端不会在后台擅自创建会话或改变你已有的终端环境。")
            help("关闭窗口后任务还在吗？", "关闭窗口或退出客户端不会结束 tmux 中的任务。电脑关机或重启会结束正在运行的进程；重新登录后只会恢复工作台服务。")
            help("手机连不上", "确认电脑开机、局域网访问已开启且已应用设置。手机与电脑需网络互通；访客 Wi-Fi、路由器设备隔离、防火墙、VPN 路由和电脑睡眠都可能阻止连接。固定引导入口不提供公网穿透。")
            help("部分文件夹无法访问", "桌面、文稿、外置磁盘等位置可能受 macOS 隐私权限保护。先使用普通项目目录；确实需要访问受保护目录时，再到系统设置的隐私与安全性中查看相应授权，不必为首次初始化预先开放所有权限。")
            help("浏览器提示证书不受信任", "原生客户端会校验本机证书，但浏览器不会继承这种校验。可从“手机与远程访问”导出自己工作台的 CA 证书，再按系统说明添加信任；仅在原生客户端内使用可跳过。")
            Link("Apple 证书导入说明", destination: URL(string: "https://support.apple.com/guide/keychain-access/add-certificates-to-a-keychain-kyca2431/mac")!)
            help("密码忘了或服务异常", "客户端管理的安装可以在基础设置重设工作台密码。先看运行状态与日志，再重启面板；重启面板不会结束 tmux 会话。不要删除整个数据目录来修复问题。")
            HStack {
                Button("复制诊断摘要") { setup.copyDiagnostics() }
                Button("查看日志") { setup.openPath(setup.paths?.logs) }.disabled(setup.paths?.logs == nil)
                Link("GitHub 下载与说明", destination: URL(string: "https://github.com/hungry-yue-s/anymux/releases")!)
            }
        }
    }
    private func help(_ title: String, _ detail: String) -> some View {
        VStack(alignment: .leading, spacing: 7) { Text(title).font(.headline); Text(detail).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) }
    }
}

private struct DesktopLogPreview: View {
    let directory: String
    @State private var file = "panel.stderr.log"
    @State private var text = "选择日志并点击读取。"
    @State private var isReading = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Picker("日志来源", selection: $file) {
                    Text("面板错误").tag("panel.stderr.log")
                    Text("会话守护错误").tag("tmux.stderr.log")
                    Text("面板输出").tag("panel.stdout.log")
                }.labelsHidden()
                Button(isReading ? "正在读取…" : "读取/刷新") {
                    let path = URL(fileURLWithPath: directory, isDirectory: true).appendingPathComponent(file).path
                    isReading = true
                    Task {
                        text = await Task.detached(priority: .utility) { Self.tail(path) }.value
                        isReading = false
                    }
                }.disabled(isReading)
            }
            ScrollView([.horizontal, .vertical]) {
                Text(text).font(.system(size: 11, design: .monospaced))
                    .textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading).padding(12)
            }
            .frame(height: 210).background(SetupStyle.surface, in: RoundedRectangle(cornerRadius: 10))
        }
    }

    nonisolated private static func tail(_ path: String) -> String {
        do {
            let file = try FileHandle(forReadingFrom: URL(fileURLWithPath: path))
            defer { try? file.close() }
            let length = try file.seekToEnd()
            let offset = length > 65_536 ? length - 65_536 : 0
            try file.seek(toOffset: offset)
            let data = try file.read(upToCount: 65_536) ?? Data()
            var lines = String(decoding: data, as: UTF8.self).split(separator: "\n", omittingEmptySubsequences: false)
            if offset > 0 && !lines.isEmpty { lines.removeFirst() }
            let text = lines.suffix(200).joined(separator: "\n")
            return text.isEmpty ? "暂时没有日志。" : text
        } catch { return "暂时无法读取此日志：" + error.localizedDescription }
    }
}

private struct SetupProgressView: View {
    @ObservedObject var setup: DesktopSetupManager
    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if setup.isBusy && setup.events.isEmpty { ProgressView("正在检查安装环境…") }
            ForEach(setup.events) { event in
                HStack(alignment: .top, spacing: 12) {
                    if event.status == "running" && setup.isBusy { ProgressView().controlSize(.small).frame(width: 20) }
                    else { Image(systemName: symbol(event.status)).foregroundStyle(color(event.status)).frame(width: 20) }
                    VStack(alignment: .leading, spacing: 4) {
                        Text(event.title).font(.system(size: 13, weight: .medium))
                        if let message = event.message { Text(message).font(.caption).foregroundStyle(.secondary).textSelection(.enabled) }
                    }
                }
            }
        }
        .padding(18).frame(maxWidth: .infinity, alignment: .leading)
        .background(SetupStyle.surface, in: RoundedRectangle(cornerRadius: 14))
        .accessibilityElement(children: .contain)
    }
    private func symbol(_ status: String) -> String { ["complete", "completed", "done", "success"].contains(status) ? "checkmark.circle.fill" : ["error", "failed", "warning"].contains(status) ? "exclamationmark.circle.fill" : "circle" }
    private func color(_ status: String) -> Color { ["complete", "completed", "done", "success"].contains(status) ? .green : ["error", "failed"].contains(status) ? .red : status == "warning" ? .orange : .secondary }
}

private struct SetupErrorView: View {
    let error: DesktopSetupError
    @ObservedObject var setup: DesktopSetupManager
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Label(error.message ?? "操作未完成", systemImage: "exclamationmark.circle.fill").font(.headline)
            if let action = error.action { Text(action).font(.callout).foregroundStyle(.secondary).textSelection(.enabled) }
            HStack { Button("复制诊断摘要") { setup.copyDiagnostics() }; Button("查看日志") { setup.openPath(setup.paths?.logs) }.disabled(setup.paths?.logs == nil) }
        }
        .padding(16).frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.orange.opacity(0.08), in: RoundedRectangle(cornerRadius: 12))
        .accessibilityElement(children: .combine)
    }
}

@ViewBuilder
private func setupField<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
    VStack(alignment: .leading, spacing: 6) { Text(title).font(.system(size: 13, weight: .medium)); content() }
}

private struct WelcomePermissionsCard: View {
    @ObservedObject var permissions: MacPermissionsManager

    var body: some View {
        let granted = permissions.fullDiskAccessStatus == .granted
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: granted ? "checkmark.shield.fill" : "hand.raised.fill")
                    .foregroundStyle(granted ? .green : .orange)
                Text("完全磁盘访问权限")
                    .font(.system(size: 13, weight: .semibold))
                Spacer()
                Text(granted ? "已授权" : (permissions.fullDiskAccessStatus == .denied ? "未授权" : "待确认"))
                    .font(.caption.weight(.medium))
                    .foregroundStyle(granted ? .green : .orange)
            }
            Text("勾选 Anymux 后，内置 tmux 与终端 Agent 共享授权。")
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            if !granted {
                HStack(spacing: 10) {
                    Button("打开完全磁盘访问权限") { permissions.request(.fullDiskAccess) }
                    Button("在 Finder 中显示 Anymux") { permissions.revealAppInFinder() }
                    Button("重新检查") { permissions.refresh() }
                }
            }
        }
        .padding(14).frame(maxWidth: .infinity, alignment: .leading)
        .background(SetupStyle.surface, in: RoundedRectangle(cornerRadius: 12))
    }
}

private struct DesktopPermissionsView: View {
    @ObservedObject var permissions: MacPermissionsManager

    var body: some View {
        let fdaGranted = permissions.fullDiskAccessStatus == .granted
        VStack(alignment: .leading, spacing: 18) {
            VStack(alignment: .leading, spacing: 6) {
                Text("系统隐私权限")
                    .font(.title3.weight(.semibold))
                Text("勾选 Anymux「完全磁盘访问权限」后，终端与 Agent 共享授权。")
                    .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            HStack(spacing: 10) {
                Button("重新检查") { permissions.refresh() }
                Button("在 Finder 中显示 Anymux") { permissions.revealAppInFinder() }
                if !fdaGranted {
                    Button("打开完全磁盘访问权限") { permissions.request(.fullDiskAccess) }
                        .buttonStyle(.borderedProminent)
                }
            }
            VStack(spacing: 0) {
                ForEach(MacPermissionKind.allCases) { kind in
                    let status = permissions.status(for: kind)
                    let badgeColor: Color = switch status {
                    case .granted, .covered: .green
                    case .denied: .orange
                    case .rejected: .red
                    case .uncheckable, .unknown: .secondary
                    }
                    HStack(alignment: .top, spacing: 14) {
                        VStack(alignment: .leading, spacing: 4) {
                            HStack(spacing: 8) {
                                Text(kind.title).font(.system(size: 14, weight: .medium))
                                Text(status.label)
                                    .font(.caption.weight(.medium))
                                    .padding(.horizontal, 7).padding(.vertical, 2)
                                    .background(badgeColor.opacity(0.14), in: Capsule())
                                    .foregroundStyle(badgeColor)
                            }
                            Text(kind.subtitle).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                            Text(permissions.statusDetail(for: kind))
                                .font(.caption2)
                                .foregroundStyle(badgeColor == .secondary ? Color.secondary : badgeColor)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        Spacer(minLength: 12)
                        Button(kind.actionLabel) { permissions.request(kind) }
                    }
                    .padding(.vertical, 14)
                    if kind != MacPermissionKind.allCases.last {
                        Rectangle().fill(SetupStyle.line).frame(height: 1)
                    }
                }
            }
            .padding(.horizontal, 16)
            .background(SetupStyle.surface, in: RoundedRectangle(cornerRadius: 14))
        }
        .onAppear { permissions.refresh() }
    }
}
