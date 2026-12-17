import CoreGraphics
import Foundation

enum NativeTerminalBridgePolicy {
    static func request(_ value: String, endpoint: URL) -> URLRequest? {
        guard value.utf8.count <= 16_384, var address = URLComponents(string: value),
              let socket = address.url, let scheme = address.scheme,
              address.user == nil, address.password == nil, address.fragment == nil,
              address.path.range(of: #"\A(?:/n/[A-Za-z0-9._-]+)?/ws/window-stream/@[0-9]+\z"#,
                                 options: .regularExpression) != nil,
              address.queryItems?.filter({ $0.name == "protocol" }).map(\.value) == ["1"],
              let host = address.host else { return nil }
        switch scheme {
        case "ws" where PanelEndpointResolver.isLoopback(host):
            address.scheme = "http"
        case "wss":
            address.scheme = "https"
        default:
            return nil
        }
        guard let http = address.url, PanelEndpointResolver.isSameOrigin(http, as: endpoint) else { return nil }
        address.path = ""
        address.query = nil
        guard let origin = address.url else { return nil }
        var request = URLRequest(url: socket)
        request.setValue(origin.absoluteString, forHTTPHeaderField: "Origin")
        return request
    }

    static func cookies(_ cookies: [HTTPCookie], for socket: URL) -> String? {
        guard let host = socket.host?.lowercased() else { return nil }
        let path = socket.path
        let matched = cookies.filter { cookie in
            let domain = cookie.domain.lowercased()
            let hostMatches = domain.hasPrefix(".")
                ? host == String(domain.dropFirst()) || host.hasSuffix(domain)
                : host == domain
            let prefix = cookie.path.hasSuffix("/") ? cookie.path : cookie.path + "/"
            return hostMatches && (path == cookie.path || path.hasPrefix(prefix))
                && (!cookie.isSecure || socket.scheme == "wss")
                && (cookie.expiresDate.map { $0 > Date() } ?? true)
        }.sorted { $0.path.count > $1.path.count }
        return HTTPCookie.requestHeaderFields(with: matched)["Cookie"]
    }

    /// Subtract overlapping web surfaces without re-exposing their intersections.
    static func visibleAreas(in rect: CGRect, avoiding occlusions: [CGRect]) -> [CGRect] {
        guard !rect.isEmpty else { return [] }
        var remaining = [rect]
        for occlusion in occlusions {
            remaining = remaining.flatMap { region -> [CGRect] in
                let cut = region.intersection(occlusion)
                guard !cut.isEmpty else { return [region] }
                return [
                    CGRect(x: region.minX, y: region.minY, width: region.width, height: cut.minY - region.minY),
                    CGRect(x: region.minX, y: cut.maxY, width: region.width, height: region.maxY - cut.maxY),
                    CGRect(x: region.minX, y: cut.minY, width: cut.minX - region.minX, height: cut.height),
                    CGRect(x: cut.maxX, y: cut.minY, width: region.maxX - cut.maxX, height: cut.height)
                ].filter { !$0.isEmpty }
            }
        }
        return remaining
    }

    struct NativeTerminalSpring: Equatable, Sendable {
        let mass: Double
        let stiffness: Double
        let damping: Double
    }

    struct NativeTerminalPaneTransition: Equatable, Sendable {
        let paneId: String
        let dx: CGFloat
        let dy: CGFloat
        let scale: CGFloat
        let opacity: CGFloat
        let pivotX: CGFloat?
        let pivotY: CGFloat?
    }

    struct NativeTerminalStageTransition: Equatable, Sendable {
        let duration: TimeInterval
        let exitDuration: TimeInterval?
        let spring: NativeTerminalSpring?
        let stageClip: CGRect?
        let incoming: [NativeTerminalPaneTransition]
        let outgoing: [NativeTerminalPaneTransition]

        init(
            duration: TimeInterval,
            stageClip: CGRect?,
            incoming: [NativeTerminalPaneTransition],
            outgoing: [NativeTerminalPaneTransition],
            exitDuration: TimeInterval? = nil,
            spring: NativeTerminalSpring? = nil
        ) {
            self.duration = duration
            self.exitDuration = exitDuration
            self.spring = spring
            self.stageClip = stageClip
            self.incoming = incoming
            self.outgoing = outgoing
        }
    }

    static func parseTransition(_ raw: Any?, scale: CGSize) -> NativeTerminalStageTransition? {
        guard let dict = raw as? [String: Any],
              scale.width.isFinite, scale.height.isFinite,
              scale.width > 0, scale.height > 0 else { return nil }
        let ms = finiteDouble(dict["durationMs"]) ?? 260
        let duration = max(0.08, min(0.6, ms / 1000.0))
        let exitDuration = finiteDouble(dict["exitDurationMs"]).map { max(0.08, min(0.6, $0 / 1000.0)) }
        let spring = parseSpring(dict["spring"])
        let stageClip = parseScaledRect(dict["stageClip"], scale: scale)
        let incoming = parsePaneTransitions(dict["incoming"], scale: scale)
        let outgoing = parsePaneTransitions(dict["outgoing"], scale: scale)
        guard !incoming.isEmpty || !outgoing.isEmpty else { return nil }
        return NativeTerminalStageTransition(
            duration: duration,
            stageClip: stageClip,
            incoming: incoming,
            outgoing: outgoing,
            exitDuration: exitDuration,
            spring: spring
        )
    }

    private static func parseSpring(_ raw: Any?) -> NativeTerminalSpring? {
        guard let dict = raw as? [String: Any],
              let mass = finiteDouble(dict["mass"]),
              let stiffness = finiteDouble(dict["stiffness"]),
              let damping = finiteDouble(dict["damping"]) else { return nil }
        return NativeTerminalSpring(
            mass: max(0.1, min(10.0, mass)),
            stiffness: max(10.0, min(2000.0, stiffness)),
            damping: max(1.0, min(200.0, damping))
        )
    }

    private static func finiteDouble(_ value: Any?) -> Double? {
        let number: Double?
        switch value {
        case let v as Double: number = v
        case let v as CGFloat: number = Double(v)
        case let v as Float: number = Double(v)
        case let v as Int: number = Double(v)
        case let v as NSNumber: number = v.doubleValue
        default: number = nil
        }
        guard let number, number.isFinite else { return nil }
        return number
    }

    private static func parseScaledRect(_ raw: Any?, scale: CGSize) -> CGRect? {
        guard let body = raw as? [String: Any],
              let x = finiteDouble(body["x"]),
              let y = finiteDouble(body["y"]),
              let width = finiteDouble(body["width"]),
              let height = finiteDouble(body["height"]),
              [x, y, width, height].allSatisfy({ abs($0) <= 100_000 }),
              width > 0, height > 0 else { return nil }
        return CGRect(
            x: CGFloat(x) * scale.width,
            y: CGFloat(y) * scale.height,
            width: CGFloat(width) * scale.width,
            height: CGFloat(height) * scale.height
        )
    }

    private static func parsePaneTransitions(_ raw: Any?, scale: CGSize) -> [NativeTerminalPaneTransition] {
        guard let list = raw as? [[String: Any]] else { return [] }
        var result: [NativeTerminalPaneTransition] = []
        result.reserveCapacity(min(list.count, 16))
        for item in list.prefix(16) {
            guard let paneId = item["paneId"] as? String,
                  paneId.range(of: #"\A%[0-9]{1,10}\z"#, options: .regularExpression) != nil,
                  let rawDx = finiteDouble(item["dx"]),
                  let rawDy = finiteDouble(item["dy"]) else { continue }
            let dx = CGFloat(max(-400, min(400, rawDx))) * scale.width
            let dy = CGFloat(max(-400, min(400, rawDy))) * scale.height
            let scaleVal = CGFloat(max(0.5, min(1.5, finiteDouble(item["scale"]) ?? 1.0)))
            let opacity = CGFloat(max(0, min(1, finiteDouble(item["opacity"]) ?? 1.0)))
            let pivotX = finiteDouble(item["pivotX"]).map { CGFloat($0) * scale.width }
            let pivotY = finiteDouble(item["pivotY"]).map { CGFloat($0) * scale.height }
            result.append(NativeTerminalPaneTransition(
                paneId: paneId,
                dx: dx,
                dy: dy,
                scale: scaleVal,
                opacity: opacity,
                pivotX: pivotX,
                pivotY: pivotY
            ))
        }
        return result
    }
}
