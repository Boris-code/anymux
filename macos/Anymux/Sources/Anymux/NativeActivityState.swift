import Foundation

enum NativeActivityKind: String, Equatable, Sendable {
    case active
    case passive
    case hidden
}

struct NativeActivitySignal: Equatable, Sendable {
    let state: NativeActivityKind
    let immediate: Bool
}

enum NativeActivityResolver {
    static func resolve(
        isVisible: Bool,
        isMiniaturized: Bool,
        isOccluded: Bool,
        isAppActive: Bool,
        isKeyWindow: Bool,
        isScreenSleeping: Bool,
        isSessionInactive: Bool
    ) -> NativeActivitySignal {
        if isScreenSleeping || isSessionInactive || isMiniaturized {
            return NativeActivitySignal(state: .hidden, immediate: true)
        }
        if !isVisible || isOccluded {
            return NativeActivitySignal(state: .hidden, immediate: false)
        }
        if isAppActive && isKeyWindow {
            return NativeActivitySignal(state: .active, immediate: true)
        }
        return NativeActivitySignal(state: .passive, immediate: false)
    }

    static func dispatchScript(for signal: NativeActivitySignal) -> String {
        let immediate = signal.immediate ? "true" : "false"
        return "document.dispatchEvent(new CustomEvent('anymux-native-activity', {detail:{state:'\(signal.state.rawValue)',immediate:\(immediate)}}))"
    }
}
