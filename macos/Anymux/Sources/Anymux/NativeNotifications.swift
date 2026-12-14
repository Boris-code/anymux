import AppKit
import Foundation
import UserNotifications

struct NativeNotificationPayload: Equatable, Sendable {
    let id: String
    let session: String
    let windowIndex: String
    let windowName: String
    let command: String
    let serverId: String?
    let sessionId: String?
    let windowId: String?
    let paneId: String?

    var hasNavigationTarget: Bool {
        (!session.isEmpty && !windowIndex.isEmpty) || windowId != nil || paneId != nil
    }

    nonisolated static func nonEmptyString(_ value: Any?) -> String? {
        if let string = value as? String {
            let trimmed = string.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : trimmed
        }
        if let number = value as? NSNumber {
            return number.stringValue
        }
        return nil
    }

    init?(messageBody: Any) {
        guard let body = messageBody as? [String: Any] else { return nil }
        let session = Self.nonEmptyString(body["session"]) ?? ""
        let windowIndex = Self.nonEmptyString(body["windowIndex"]) ?? ""
        let serverId = Self.nonEmptyString(body["serverId"])
        let sessionId = Self.nonEmptyString(body["sessionId"])
        let windowId = Self.nonEmptyString(body["windowId"])
        let paneId = Self.nonEmptyString(body["paneId"])
        let hasLegacy = !session.isEmpty && !windowIndex.isEmpty
        let hasModern = windowId != nil || paneId != nil
        guard hasLegacy || hasModern else { return nil }

        self.id = Self.nonEmptyString(body["id"]) ?? UUID().uuidString
        self.session = session
        self.windowIndex = windowIndex
        self.windowName = body["windowName"] as? String ?? ""
        self.command = body["command"] as? String ?? ""
        self.serverId = serverId
        self.sessionId = sessionId
        self.windowId = windowId
        self.paneId = paneId
    }

    init?(id: String, userInfo: [AnyHashable: Any]) {
        let session = Self.nonEmptyString(userInfo["session"]) ?? ""
        let windowIndex = Self.nonEmptyString(userInfo["windowIndex"]) ?? ""
        let serverId = Self.nonEmptyString(userInfo["serverId"])
        let sessionId = Self.nonEmptyString(userInfo["sessionId"])
        let windowId = Self.nonEmptyString(userInfo["windowId"])
        let paneId = Self.nonEmptyString(userInfo["paneId"])
        let payload = NativeNotificationPayload(
            id: id,
            session: session,
            windowIndex: windowIndex,
            windowName: userInfo["windowName"] as? String ?? "",
            command: userInfo["command"] as? String ?? "",
            serverId: serverId,
            sessionId: sessionId,
            windowId: windowId,
            paneId: paneId
        )
        guard payload.hasNavigationTarget else { return nil }
        self = payload
    }

    init(
        id: String,
        session: String,
        windowIndex: String,
        windowName: String,
        command: String,
        serverId: String? = nil,
        sessionId: String? = nil,
        windowId: String? = nil,
        paneId: String? = nil
    ) {
        self.id = id
        self.session = session
        self.windowIndex = windowIndex
        self.windowName = windowName
        self.command = command
        self.serverId = serverId
        self.sessionId = sessionId
        self.windowId = windowId
        self.paneId = paneId
    }

    func userInfoDictionary() -> [AnyHashable: Any] {
        var info: [AnyHashable: Any] = [
            "session": session,
            "windowIndex": windowIndex,
            "windowName": windowName,
            "command": command,
        ]
        if let serverId { info["serverId"] = serverId }
        if let sessionId { info["sessionId"] = sessionId }
        if let windowId { info["windowId"] = windowId }
        if let paneId { info["paneId"] = paneId }
        return info
    }

    func jsPayload() -> [String: Any] {
        var payload: [String: Any] = [
            "id": id,
            "session": session,
            "windowIndex": windowIndex,
            "windowName": windowName,
            "command": command,
        ]
        if let serverId { payload["serverId"] = serverId }
        if let sessionId { payload["sessionId"] = sessionId }
        if let windowId { payload["windowId"] = windowId }
        if let paneId { payload["paneId"] = paneId }
        return payload
    }
}

final class NativeNotificationCenter: NSObject, UNUserNotificationCenterDelegate, @unchecked Sendable {
    static let shared = NativeNotificationCenter()

    @MainActor var activationHandler: ((NativeNotificationPayload) -> Void)?

    private let center = UNUserNotificationCenter.current()

    func installDelegate() {
        center.delegate = self
    }

    func requestAuthorization() async -> Bool {
        (try? await center.requestAuthorization(options: [.alert, .sound])) ?? false
    }

    func authorizationStatus() async -> UNAuthorizationStatus {
        await center.notificationSettings().authorizationStatus
    }

    func deliver(_ payload: NativeNotificationPayload) async {
        let status = await authorizationStatus()
        guard status == .authorized || status == .provisional else { return }

        let content = UNMutableNotificationContent()
        if !payload.windowName.isEmpty && !payload.session.isEmpty && !payload.windowIndex.isEmpty {
            content.title = "\(payload.session) · \(payload.windowIndex): \(payload.windowName)"
        } else if !payload.session.isEmpty && !payload.windowIndex.isEmpty {
            content.title = "\(payload.session) · window \(payload.windowIndex)"
        } else if !payload.windowName.isEmpty {
            content.title = payload.session.isEmpty ? payload.windowName : "\(payload.session) · \(payload.windowName)"
        } else if !payload.session.isEmpty {
            content.title = payload.session
        } else {
            content.title = "Anymux"
        }
        let semanticPrefixes = ["等待", "Agent", "任务", "自动化"]
        let isSemantic = payload.command.contains(" · ")
            || semanticPrefixes.contains { payload.command.hasPrefix($0) }
        content.body = payload.command.isEmpty
            ? "命令已完成"
            : (isSemantic ? payload.command : "命令完成：\(payload.command)")
        content.sound = .default
        content.userInfo = payload.userInfoDictionary()
        let identifier = payload.id.isEmpty ? UUID().uuidString : payload.id
        try? await center.add(UNNotificationRequest(identifier: identifier, content: content, trigger: nil))
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .sound])
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let info = response.notification.request.content.userInfo
        let payload = NativeNotificationPayload(
            id: response.notification.request.identifier,
            userInfo: info
        )
        completionHandler()
        guard let payload else { return }
        Task { @MainActor in
            self.activationHandler?(payload)
        }
    }
}
