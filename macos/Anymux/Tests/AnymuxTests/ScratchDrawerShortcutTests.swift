import AppKit
import Foundation
import SwiftTerm

private struct ShortcutTestFailure: Error, CustomStringConvertible {
    let description: String
}

private func expect(_ condition: @autoclosure () -> Bool, _ message: String) throws {
    if !condition() { throw ShortcutTestFailure(description: message) }
}

private func makeKeyEvent(
    characters: String,
    charactersIgnoringModifiers: String,
    modifierFlags: NSEvent.ModifierFlags,
    keyCode: UInt16
) throws -> NSEvent {
    guard let event = NSEvent.keyEvent(
        with: .keyDown,
        location: .zero,
        modifierFlags: modifierFlags,
        timestamp: 0,
        windowNumber: 0,
        context: nil,
        characters: characters,
        charactersIgnoringModifiers: charactersIgnoringModifiers,
        isARepeat: false,
        keyCode: keyCode
    ) else {
        throw ShortcutTestFailure(description: "failed to synthesize NSEvent for keyCode \(keyCode)")
    }
    return event
}

@main
@MainActor
struct ScratchDrawerShortcutTests {
    static func main() throws {
        _ = NSApplication.shared
        try testCommandBackslashForwarding()
        try testNonCommandOrModifiedBackslashNotIntercepted()
        try testExistingPanelShortcutsPreserved()
        print("ScratchDrawer Swift shortcut tests passed: Cmd+\\ forwarding, modifier guards, and existing panel shortcuts")
    }

    private static func testCommandBackslashForwarding() throws {
        let surface = NativeTerminalSurface(frame: CGRect(x: 0, y: 0, width: 400, height: 240))
        var received: [(String, Bool, Bool)] = []
        surface.onInteraction = { interaction in
            if case let .shortcut(key, shift, alt) = interaction {
                received.append((key, shift, alt))
            }
        }

        let cmdBackslash = try makeKeyEvent(
            characters: "\\",
            charactersIgnoringModifiers: "\\",
            modifierFlags: .command,
            keyCode: 42
        )
        let handled = surface.performKeyEquivalent(with: cmdBackslash)
        try expect(handled, "Cmd+\\ must be intercepted and return true from performKeyEquivalent")
        try expect(received.count == 1, "Cmd+\\ must emit one shortcut interaction (got \(received.count))")
        try expect(
            received[0].0 == "\\" && received[0].1 == false && received[0].2 == false,
            "Cmd+\\ must emit .shortcut(\"\\\\\", shift: false, alt: false), got \(received[0])"
        )

        received.removeAll()
        let cmdCapsBackslash = try makeKeyEvent(
            characters: "\\",
            charactersIgnoringModifiers: "\\",
            modifierFlags: [.command, .capsLock],
            keyCode: 42
        )
        try expect(surface.performKeyEquivalent(with: cmdCapsBackslash), "Cmd+\\ with CapsLock must still forward")
        try expect(received.count == 1 && received[0] == ("\\", false, false), "Cmd+\\ with CapsLock mismatch")
    }

    private static func testNonCommandOrModifiedBackslashNotIntercepted() throws {
        let surface = NativeTerminalSurface(frame: CGRect(x: 0, y: 0, width: 400, height: 240))
        var received: [(String, Bool, Bool)] = []
        surface.onInteraction = { interaction in
            if case let .shortcut(key, shift, alt) = interaction {
                received.append((key, shift, alt))
            }
        }

        let cases: [(String, String, String, NSEvent.ModifierFlags)] = [
            ("plain \\", "\\", "\\", []),
            ("Ctrl+\\", "\u{1c}", "\\", .control),
            ("Option+\\", "\\", "\\", .option),
            ("Cmd+Option+\\", "\\", "\\", [.command, .option]),
            ("Cmd+Ctrl+\\", "\\", "\\", [.command, .control]),
            ("Cmd+Shift+\\", "|", "\\", [.command, .shift]),
        ]

        for (label, chars, unmod, flags) in cases {
            let event = try makeKeyEvent(
                characters: chars,
                charactersIgnoringModifiers: unmod,
                modifierFlags: flags,
                keyCode: 42
            )
            let handled = surface.performKeyEquivalent(with: event)
            try expect(!handled, "\(label) must NOT be intercepted by performKeyEquivalent")
            try expect(received.isEmpty, "\(label) must NOT emit .shortcut interaction")
        }
    }

    private static func testExistingPanelShortcutsPreserved() throws {
        let surface = NativeTerminalSurface(frame: CGRect(x: 0, y: 0, width: 400, height: 240))
        var received: [(String, Bool, Bool)] = []
        surface.onInteraction = { interaction in
            if case let .shortcut(key, shift, alt) = interaction {
                received.append((key, shift, alt))
            }
        }

        let cmdK = try makeKeyEvent(characters: "k", charactersIgnoringModifiers: "k", modifierFlags: .command, keyCode: 40)
        let cmdL = try makeKeyEvent(characters: "l", charactersIgnoringModifiers: "l", modifierFlags: .command, keyCode: 37)
        let cmdShiftO = try makeKeyEvent(characters: "O", charactersIgnoringModifiers: "O", modifierFlags: [.command, .shift], keyCode: 31)
        let optShiftP = try makeKeyEvent(characters: "P", charactersIgnoringModifiers: "P", modifierFlags: [.option, .shift], keyCode: 35)

        try expect(surface.performKeyEquivalent(with: cmdK), "Cmd+K must remain forwarded")
        try expect(surface.performKeyEquivalent(with: cmdL), "Cmd+L must remain forwarded")
        try expect(surface.performKeyEquivalent(with: cmdShiftO), "Cmd+Shift+O must remain forwarded")
        try expect(surface.performKeyEquivalent(with: optShiftP), "Opt+Shift+P must remain forwarded")
        try expect(received.count == 4, "expected 4 existing shortcut events")
        try expect(received[0] == ("k", false, false), "Cmd+K payload mismatch")
        try expect(received[1] == ("l", false, false), "Cmd+L payload mismatch")
        try expect(received[2] == ("o", true, false), "Cmd+Shift+O payload mismatch")
        try expect(received[3] == ("p", true, true), "Opt+Shift+P payload mismatch")
    }
}
