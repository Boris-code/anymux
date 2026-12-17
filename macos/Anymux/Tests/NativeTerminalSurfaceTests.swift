import AppKit
import SwiftTerm

@main
@MainActor
struct NativeTerminalSurfaceTests {
    static func main() throws {
        _ = NSApplication.shared
        let parent = NSView(frame: CGRect(x: 0, y: 0, width: 800, height: 450))
        let viewport = NativeTerminalViewport(frame: parent.bounds)
        parent.addSubview(viewport)
        let surface = viewport.surface
        try surface.startMetal()
        precondition(surface.isUsingMetalRenderer)
        surface.applyAppearance(theme: [
            "background": "#223344", "foreground": "#ddeeff",
            "allowTransparency": true, "backgroundOpacity": 0.35,
        ], typography: ["fontSize": 14, "lineHeight": 1.2], revision: 1)
        precondition(abs(surface.backgroundOpacity - 0.35) < 0.01)
        // Repeated revision 1 short-circuits before re-serializing or updating properties
        surface.applyAppearance(theme: [
            "background": "#556677", "foreground": "#ffffff",
            "allowTransparency": true, "backgroundOpacity": 0.85,
        ], typography: ["fontSize": 16, "lineHeight": 1.5], revision: 1)
        precondition(abs(surface.backgroundOpacity - 0.35) < 0.01)
        let fontA = NativeTerminalSurface.resolveFont(familyList: "Menlo, monospace", size: 14)
        let fontB = NativeTerminalSurface.resolveFont(familyList: "Menlo, monospace", size: 14)
        precondition(fontA === fontB)
        surface.applyGrid(NativeTerminalGrid(cols: 80, rows: 24))
        viewport.setVisibleAreas([CGRect(x: 0, y: 0, width: 100, height: 100)])
        precondition(viewport.layer?.mask != nil)
        precondition(viewport.hitTest(CGPoint(x: 10, y: 440)) != nil)
        precondition(viewport.hitTest(CGPoint(x: 110, y: 440)) == nil)
        viewport.setVisibleAreas([viewport.bounds])
        precondition(viewport.layer?.mask == nil)
        precondition(viewport.hitTest(CGPoint(x: 110, y: 440)) != nil)
        viewport.setVisibleAreas([CGRect(x: 0, y: 0, width: 100, height: 100)])
        viewport.setHitTestingEnabled(false)
        precondition(viewport.hitTest(CGPoint(x: 10, y: 440)) == nil)

        var input: [Data] = []
        surface.inputAllowed = true
        surface.onInput = { bytes in input.append(bytes); return true }
        let noReplacement = NSRange(location: NSNotFound, length: 0)
        surface.setMarkedText("zhong", selectedRange: NSRange(location: 5, length: 0), replacementRange: noReplacement)
        precondition(surface.hasMarkedText() && input.isEmpty)
        surface.insertText("中文", replacementRange: noReplacement)
        precondition(!surface.hasMarkedText() && input == [Data("中文".utf8)])
        surface.pasteText("a\u{1b}[201~b", forceBracketedPaste: true)
        precondition(input.last == Data("\u{1b}[200~a␛[201~b\u{1b}[201~".utf8))

        input.removeAll()
        surface.render(.output(Data("\u{1b}[6n".utf8)))
        precondition(input.isEmpty)
        let link = "file:///tmp/native-example.md"
        surface.render(.output(Data("\u{1b}[H\u{1b}]8;;\(link)\u{7}文档\u{1b}]8;;\u{7}".utf8)))
        let resolved = surface.getTerminal().link(at: .screen(Position(col: 0, row: 0)), mode: .explicitOnly)
        precondition(resolved == link)
        surface.selectAll(nil)
        precondition(surface.getSelection()?.contains("文档") == true)
        precondition(surface.responds(to: NSSelectorFromString("copy:")))

        // Scrollback preservation across narrow reflow + snapshot restore
        let wideGrid = NativeTerminalGrid(cols: 80, rows: 24)
        let widePayload = (1...150).map { "line-\($0) " + String(repeating: "x", count: 70) }.joined(separator: "\r\n")
        surface.replaceSnapshot(.snapshot(wideGrid, Data(widePayload.utf8)), historyLines: 126)
        surface.scrollTo(row: 120)
        precondition(surface.scrollPosition > 0.9 && surface.scrollPosition < 0.999)
        surface.applyGrid(NativeTerminalGrid(cols: 40, rows: 12))
        surface.replaceSnapshot(.snapshot(wideGrid, Data(widePayload.utf8)), historyLines: 126)
        precondition(surface.scrollPosition > 0.7 && surface.scrollPosition < 0.999)

        // Truncated snapshot fallback keeps proportional position instead of clamping to 0
        surface.scrollTo(row: 75)
        let truncPayload = (1...60).map { "trunc-\($0) " + String(repeating: "y", count: 70) }.joined(separator: "\r\n")
        surface.applyGrid(NativeTerminalGrid(cols: 40, rows: 12))
        surface.replaceSnapshot(.snapshot(wideGrid, Data(truncPayload.utf8)), historyLines: 36)
        precondition(surface.scrollPosition > 0.35 && surface.scrollPosition < 0.9)
        precondition(surface.hasRenderedSnapshot)

        print("SwiftTerm Metal surface checks passed: composition, selection, OSC 8, paste, scrollback preservation and overlay hit testing")
    }
}
