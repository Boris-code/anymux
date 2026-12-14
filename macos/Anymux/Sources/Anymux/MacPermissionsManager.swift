import AppKit
import ApplicationServices
import Combine
import CoreGraphics
import CoreServices
import Darwin
import Foundation

enum MacPermissionStatus: String, Sendable {
    case granted
    case covered
    case denied
    case rejected
    case uncheckable
    case unknown

    var label: String {
        switch self {
        case .granted: "已授权"
        case .covered: "已覆盖"
        case .denied: "未授权"
        case .rejected: "已拒绝"
        case .uncheckable: "需在系统设置查看"
        case .unknown: "无法检测"
        }
    }
}

enum MacPermissionKind: String, CaseIterable, Identifiable, Sendable {
    case fullDiskAccess = "full-disk-access"
    case filesAndFolders = "files-and-folders"
    case localNetwork = "local-network"
    case automation = "automation"
    case accessibility = "accessibility"
    case screenRecording = "screen"

    var id: String { rawValue }

    var title: String {
        switch self {
        case .fullDiskAccess: "完全磁盘访问权限"
        case .filesAndFolders: "文件和文件夹"
        case .localNetwork: "本地网络"
        case .automation: "自动化（Apple Events）"
        case .accessibility: "辅助功能"
        case .screenRecording: "屏幕录制"
        }
    }

    var subtitle: String {
        switch self {
        case .fullDiskAccess:
            "推荐优先开启。允许 Anymux 及其终端中的 Agent 访问桌面、文稿、下载与其他应用目录，避免使用中反复弹窗。"
        case .filesAndFolders:
            "如果暂不开启完全磁盘访问，可在此单独放行桌面、文稿与下载文件夹。"
        case .localNetwork:
            "允许终端与 Agent 连接本地开发服务及局域网设备。"
        case .automation:
            "允许开发脚本通过 osascript 控制其他本地应用。"
        case .accessibility:
            "允许自动化工具或辅助脚本注入按键与读取窗口状态。"
        case .screenRecording:
            "允许本地截图与视觉检查工具读取屏幕内容。"
        }
    }

    var actionLabel: String {
        switch self {
        case .accessibility, .automation, .localNetwork: "请求授权"
        case .fullDiskAccess, .filesAndFolders, .screenRecording: "打开系统设置"
        }
    }

    var settingsURLString: String {
        switch self {
        case .fullDiskAccess:
            "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"
        case .filesAndFolders:
            "x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders"
        case .localNetwork:
            "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_LocalNetwork"
        case .automation:
            "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation"
        case .accessibility:
            "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
        case .screenRecording:
            "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
        }
    }
}

@MainActor
final class MacPermissionsManager: ObservableObject {
    @Published private(set) var statuses: [MacPermissionKind: MacPermissionStatus] = [:]
    @Published private(set) var isRefreshing = false

    var shouldRefreshOnActivate: @MainActor () -> Bool
    private var activationCancellable: AnyCancellable?
    private var pendingActivationRefresh = false

    init(shouldRefreshOnActivate: @escaping @MainActor () -> Bool = { false }) {
        self.shouldRefreshOnActivate = shouldRefreshOnActivate
        activationCancellable = NotificationCenter.default
            .publisher(for: NSApplication.didBecomeActiveNotification)
            .receive(on: RunLoop.main)
            .sink { [weak self] _ in
                self?.handleDidBecomeActive()
            }
    }

    @discardableResult
    func handleDidBecomeActive() -> Bool {
        guard pendingActivationRefresh || shouldRefreshOnActivate() else { return false }
        pendingActivationRefresh = false
        refresh()
        return true
    }

    var fullDiskAccessStatus: MacPermissionStatus {
        statuses[.fullDiskAccess] ?? .unknown
    }

    func status(for kind: MacPermissionKind) -> MacPermissionStatus {
        statuses[kind] ?? .unknown
    }

    nonisolated static func defaultFullDiskAccessProbeURLs(
        homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser,
        includeSystemDatabase: Bool = true
    ) -> [URL] {
        var urls: [URL] = [
            homeDirectory
                .appendingPathComponent("Library", isDirectory: true)
                .appendingPathComponent("Application Support", isDirectory: true)
                .appendingPathComponent("com.apple.TCC", isDirectory: true)
                .appendingPathComponent("TCC.db", isDirectory: false),
        ]
        if includeSystemDatabase {
            urls.append(URL(fileURLWithPath: "/Library/Application Support/com.apple.TCC/TCC.db", isDirectory: false))
        }
        urls.append(
            homeDirectory
                .appendingPathComponent("Library", isDirectory: true)
                .appendingPathComponent("Safari", isDirectory: true)
                .appendingPathComponent("Bookmarks.plist", isDirectory: false)
        )
        urls.append(
            homeDirectory
                .appendingPathComponent("Library", isDirectory: true)
                .appendingPathComponent("Messages", isDirectory: true)
                .appendingPathComponent("chat.db", isDirectory: false)
        )
        return urls
    }

    /// Reads 1 byte from TCC-protected files without prompting; `access()` would bypass MAC enforcement.
    nonisolated static func probeFullDiskAccess(probeURLs: [URL]) -> MacPermissionStatus {
        for probeURL in probeURLs {
            let fd = Darwin.open(probeURL.path, O_RDONLY)
            if fd >= 0 {
                var byte: UInt8 = 0
                let readCount = Darwin.read(fd, &byte, 1)
                let readErrno = errno
                Darwin.close(fd)
                if readCount >= 0 { return .granted }
                if readErrno == EPERM || readErrno == EACCES { return .denied }
                continue
            }
            let openErrno = errno
            if openErrno == EPERM || openErrno == EACCES { return .denied }
        }
        return .unknown
    }

    nonisolated static func probeFullDiskAccess(
        homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser
    ) -> MacPermissionStatus {
        let isRealHome = homeDirectory.standardizedFileURL == FileManager.default.homeDirectoryForCurrentUser.standardizedFileURL
        return probeFullDiskAccess(
            probeURLs: defaultFullDiskAccessProbeURLs(
                homeDirectory: homeDirectory,
                includeSystemDatabase: isRealHome
            )
        )
    }

    nonisolated static func queryAutomationPermission(
        bundleID: String,
        askUserIfNeeded: Bool
    ) -> MacPermissionStatus {
        guard let targetDesc = NSAppleEventDescriptor(bundleIdentifier: bundleID).aeDesc else {
            return .uncheckable
        }
        let status = Int(AEDeterminePermissionToAutomateTarget(targetDesc, typeWildCard, typeWildCard, askUserIfNeeded))
        if status == Int(noErr) { return .granted }
        if status == Int(errAEEventNotPermitted) { return .rejected }
        if status == Int(errAEEventWouldRequireUserConsent) { return .denied }
        return .uncheckable
    }

    /// Queries Apple Events automation status silently (`askUserIfNeeded = false`).
    nonisolated static func probeAutomationStatus() -> MacPermissionStatus {
        let targetBundleIDs = ["com.apple.finder", "com.apple.systemevents"]
        var hasGranted = false
        var hasRejected = false
        var hasUndetermined = false

        for bundleID in targetBundleIDs {
            switch queryAutomationPermission(bundleID: bundleID, askUserIfNeeded: false) {
            case .granted: hasGranted = true
            case .rejected: hasRejected = true
            case .denied: hasUndetermined = true
            default: break
            }
        }

        if hasGranted { return .granted }
        if hasRejected { return .rejected }
        if hasUndetermined { return .denied }
        return .uncheckable
    }

    nonisolated static func triggerLocalNetworkPrompt() {
        let fd = Darwin.socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP)
        guard fd >= 0 else { return }
        defer { Darwin.close(fd) }
        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = in_port_t(5353).bigEndian
        inet_pton(AF_INET, "224.0.0.251", &addr.sin_addr)
        var payload: UInt8 = 0
        withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
                _ = Darwin.sendto(fd, &payload, 1, 0, sockPtr, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
    }

    @discardableResult
    nonisolated static func triggerAutomationPrompt(bundleID: String = "com.apple.finder") -> MacPermissionStatus {
        queryAutomationPermission(bundleID: bundleID, askUserIfNeeded: true)
    }

    func statusDetail(for kind: MacPermissionKind) -> String {
        let current = status(for: kind)
        switch kind {
        case .fullDiskAccess:
            switch current {
            case .granted: return "当前 Anymux 应用已获得完全磁盘访问权限"
            case .denied: return "当前 Anymux 应用尚未获得完全磁盘访问权限"
            default: return "暂无法确认完全磁盘访问状态，请在系统设置中查看"
            }
        case .filesAndFolders:
            return current == .covered
                ? "已由「完全磁盘访问权限」自动覆盖桌面、文稿与下载目录"
                : "未开启完全磁盘访问；macOS 不支持静默查询单个目录授权，可在系统设置查看"
        case .localNetwork:
            return "macOS 未提供静默查询本地网络授权状态的接口，可在系统设置确认"
        case .automation:
            switch current {
            case .granted: return "已获准向系统应用发送 Apple Events（如访达 / System Events）"
            case .rejected: return "自动化控制在系统设置中已被拒绝，可在列表内重新勾选"
            case .denied: return "尚未获得自动化控制授权，可点击右侧请求或前往系统设置开启"
            case .uncheckable: return "目标应用未运行，请在系统设置中按目标应用确认"
            default: return "暂无法确认自动化状态，请在系统设置中查看"
            }
        case .accessibility:
            return current == .granted ? "当前已获得辅助功能授权" : "当前尚未获得辅助功能授权"
        case .screenRecording:
            return current == .granted ? "当前已获得屏幕录制授权" : "当前尚未获得屏幕录制授权"
        }
    }

    func refresh() {
        guard !isRefreshing else { return }
        isRefreshing = true
        Task {
            let (fda, automation) = await Task.detached(priority: .utility) {
                (Self.probeFullDiskAccess(), Self.probeAutomationStatus())
            }.value
            let ax: MacPermissionStatus = AXIsProcessTrusted() ? .granted : .denied
            let screen: MacPermissionStatus = CGPreflightScreenCaptureAccess() ? .granted : .denied
            let files: MacPermissionStatus = fda == .granted ? .covered : .uncheckable
            statuses = [
                .fullDiskAccess: fda,
                .filesAndFolders: files,
                .localNetwork: .uncheckable,
                .automation: automation,
                .accessibility: ax,
                .screenRecording: screen,
            ]
            isRefreshing = false
        }
    }

    func openSystemSettings(for kind: MacPermissionKind) {
        guard let url = URL(string: kind.settingsURLString) else { return }
        NSWorkspace.shared.open(url)
    }

    func request(_ kind: MacPermissionKind) {
        pendingActivationRefresh = true
        switch kind {
        case .accessibility:
            let options = ["AXTrustedCheckOptionPrompt": true] as CFDictionary
            if AXIsProcessTrustedWithOptions(options) {
                refresh()
            } else {
                openSystemSettings(for: kind)
            }
        case .automation:
            Task {
                let result = await Task.detached(priority: .utility) { Self.triggerAutomationPrompt() }.value
                refresh()
                if result != .granted {
                    openSystemSettings(for: kind)
                }
            }
        case .localNetwork:
            Task {
                await Task.detached(priority: .utility) { Self.triggerLocalNetworkPrompt() }.value
                openSystemSettings(for: kind)
            }
        case .fullDiskAccess, .filesAndFolders, .screenRecording:
            openSystemSettings(for: kind)
        }
    }

    func revealAppInFinder() {
        NSWorkspace.shared.activateFileViewerSelecting([Bundle.main.bundleURL])
    }
}
