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
        precondition(viewport.layer?.mask == nil)
        precondition(viewport.hitTest(CGPoint(x: 10, y: 440)) != nil)
        precondition(viewport.hitTest(CGPoint(x: 110, y: 440)) == nil)
        viewport.setVisibleAreas([CGRect(x: 0, y: 0, width: 200, height: 120)])
        precondition(viewport.layer?.mask == nil)
        viewport.setVisibleAreas([
            CGRect(x: 0, y: 0, width: 100, height: 100),
            CGRect(x: 120, y: 0, width: 100, height: 100),
        ])
        precondition(viewport.layer?.mask != nil)
        precondition(viewport.hitTest(CGPoint(x: 10, y: 440)) != nil)
        precondition(viewport.hitTest(CGPoint(x: 110, y: 440)) == nil)
        precondition(viewport.hitTest(CGPoint(x: 130, y: 440)) != nil)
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

        // SharedMetalContext sharing & offscreen Metal snapshot orientation
        let snapshotViewport = NativeTerminalViewport(frame: NSRect(x: 0, y: 0, width: 400, height: 200))
        parent.addSubview(snapshotViewport)
        let snapshotSurface = snapshotViewport.surface
        try snapshotSurface.startMetal()
        precondition(surface.metalSharedContextIdentifier != nil)
        precondition(surface.metalSharedContextIdentifier == snapshotSurface.metalSharedContextIdentifier)

        snapshotSurface.applyAppearance(
            theme: ["background": "#112233", "foreground": "#ffffff"],
            typography: ["fontSize": 14, "lineHeight": 1.0],
            revision: 1
        )
        snapshotSurface.applyGrid(NativeTerminalGrid(cols: 40, rows: 10))
        snapshotSurface.render(.output(Data(("\u{1b}[?25l\u{1b}[1;1H" + String(repeating: "#", count: 40)).utf8)))
        guard let image = snapshotSurface.captureMetalSnapshot() else {
            fatalError("captureMetalSnapshot returned nil")
        }
        precondition(image.width > 0 && image.height > 0)
        precondition(image.bitsPerPixel == 32)
        guard let pixelData = image.dataProvider?.data as Data? else {
            fatalError("captureMetalSnapshot image missing pixel data")
        }
        let bytesPerRow = image.bytesPerRow
        let bgOffset = (image.height - 1) * bytesPerRow
        let bgB = Int(pixelData[bgOffset])
        let bgG = Int(pixelData[bgOffset + 1])
        let bgR = Int(pixelData[bgOffset + 2])
        func countNonBackgroundPixels(rows: Range<Int>) -> Int {
            var count = 0
            for y in rows {
                let rowStart = y * bytesPerRow
                for x in 0..<image.width {
                    let offset = rowStart + x * 4
                    let diff = max(
                        abs(Int(pixelData[offset]) - bgB),
                        abs(Int(pixelData[offset + 1]) - bgG),
                        abs(Int(pixelData[offset + 2]) - bgR)
                    )
                    if diff > 24 { count += 1 }
                }
            }
            return count
        }
        let topBandCount = countNonBackgroundPixels(rows: 0..<max(1, image.height / 10))
        let bottomBandCount = countNonBackgroundPixels(rows: (image.height / 2)..<image.height)
        precondition(topBandCount > 0)
        precondition(bottomBandCount == 0)

        snapshotViewport.setFrozenSnapshot(image, backingScale: 2)
        precondition(snapshotViewport.isSnapshotFrozen)
        precondition(snapshotSurface.nativeView.isHidden)
        precondition(snapshotSurface.metalPresentsWithTransaction)
        snapshotViewport.setFrozenSnapshot(nil, backingScale: 1)
        precondition(!snapshotViewport.isSnapshotFrozen)
        precondition(!snapshotSurface.nativeView.isHidden)
        precondition(!snapshotSurface.metalPresentsWithTransaction)

        print("SwiftTerm Metal surface checks passed: composition, selection, OSC 8, paste, scrollback preservation, overlay hit testing, shared context, and snapshot orientation")
    }
}
