import AppKit
import Foundation
import SwiftTerm
import WebKit

private struct SurfaceTestFailure: Error, CustomStringConvertible {
    let description: String
}

private func expect(_ condition: @autoclosure () -> Bool, _ message: String) throws {
    if !condition() { throw SurfaceTestFailure(description: message) }
}

@main
@MainActor
struct Wave7ASurfaceFixesTests {
    static func main() throws {
        _ = NSApplication.shared
        try testOSC52ClipboardCopy()
        try testDuplicateTransitionPaneIdSafety()
        try testCSSFontFamilyLookup()
        try testPasteTextOverImageHeuristic()
        try testWallpaperDecodeSkipAndDefaultMode()
        try testChildWindowHandlerIsolation()
        print("Wave 7A Metal surface & WebKit checks passed: live OSC 52 copy, snapshot OSC 52 guard, duplicate transition paneId safety, CSS font lookup, paste text-over-image contract, wallpaper skip-decode/default mode, child window isolation")
    }

    private static func testOSC52ClipboardCopy() throws {
        let board = NSPasteboard.general
        let savedText = board.string(forType: .string)
        defer {
            board.clearContents()
            if let savedText {
                board.setString(savedText, forType: .string)
            }
        }

        let sentinel = "anymux-sentinel-\(UUID().uuidString)"
        board.clearContents()
        board.setString(sentinel, forType: .string)

        let surface = NativeTerminalSurface(frame: CGRect(x: 0, y: 0, width: 800, height: 450))
        try surface.startMetal()
        surface.inputAllowed = true
        var inputs: [Data] = []
        surface.onInput = { bytes in
            inputs.append(bytes)
            return true
        }

        let grid = NativeTerminalGrid(cols: 80, rows: 24)
        let snapshotCopy = Data("should-not-copy-from-snapshot".utf8).base64EncodedString()
        surface.render(.snapshot(grid, Data("\u{1b}]52;c;\(snapshotCopy)\u{07}".utf8)))
        try expect(board.string(forType: .string) == sentinel, "OSC 52 inside snapshot replay must not overwrite clipboard")

        let liveText = "anymux-live-osc52-\(UUID().uuidString)"
        let liveCopy = Data(liveText.utf8).base64EncodedString()
        surface.render(.output(Data("\u{1b}]52;c;\(liveCopy)\u{07}".utf8)))
        try expect(board.string(forType: .string) == liveText, "live OSC 52 output must reach NSPasteboard")

        // DSR query in live output must still NOT bounce back into onInput
        inputs.removeAll()
        surface.render(.output(Data("\u{1b}[6n".utf8)))
        try expect(inputs.isEmpty, "terminal query response during live output feed must stay suppressed")
    }

    private static func testDuplicateTransitionPaneIdSafety() throws {
        let parsed = NativeTerminalBridgePolicy.parseTransition([
            "durationMs": 200,
            "incoming": [
                ["paneId": "%5", "dx": 10, "dy": 0, "scale": 1.0, "opacity": 0.2],
                ["paneId": "%5", "dx": 40, "dy": 5, "scale": 0.9, "opacity": 0.8],
            ],
            "outgoing": [
                ["paneId": "%9", "dx": -10, "dy": 0, "scale": 1.0, "opacity": 0.5],
                ["paneId": "%9", "dx": -30, "dy": 2, "scale": 0.8, "opacity": 0.0],
            ],
        ], scale: CGSize(width: 1, height: 1))
        try expect(parsed != nil, "duplicate paneId transition payload should parse")
        let incoming = NativeTerminalWorkspace.indexTransitions(parsed!.incoming)
        let outgoing = NativeTerminalWorkspace.indexTransitions(parsed!.outgoing)
        try expect(incoming.count == 1 && incoming["%5"]?.dx == 40, "duplicate incoming paneId must keep latest without crashing")
        try expect(outgoing.count == 1 && outgoing["%9"]?.dx == -30, "duplicate outgoing paneId must keep latest without crashing")
    }

    private static func testCSSFontFamilyLookup() throws {
        let courier = NativeTerminalSurface.resolveFont(familyList: "'NonExistentFontXYZ', 'Courier New', monospace", size: 14)
        try expect(courier.familyName == "Courier New", "CSS family name 'Courier New' must resolve via NSFontDescriptor (got \(courier.fontName) / \(courier.familyName ?? "nil"))")

        let menlo = NativeTerminalSurface.resolveFont(familyList: "Menlo, monospace", size: 15)
        try expect(menlo.familyName == "Menlo" && !menlo.fontDescriptor.symbolicTraits.contains(.bold) && !menlo.fontDescriptor.symbolicTraits.contains(.italic),
                   "Menlo family lookup must resolve regular face (got \(menlo.fontName))")

        let fallback = NativeTerminalSurface.resolveFont(familyList: "'MissingA', 'MissingB', monospace", size: 14)
        let systemMono = NSFont.monospacedSystemFont(ofSize: 14, weight: .regular)
        try expect(fallback.fontName == systemMono.fontName, "missing CSS font list must fall back to monospacedSystemFont")
    }

    private static func testPasteTextOverImageHeuristic() throws {
        let pngFile = URL(fileURLWithPath: "/tmp/screenshot.png")
        let mdFile = URL(fileURLWithPath: "/tmp/readme.md")

        // Text + URL with preview TIFF -> paste text
        try expect(
            NativeTerminalSurface.decidePaste(
                text: "see https://example.com/a.png for details",
                files: [],
                hasImageData: true,
                html: nil,
                allowUpload: true
            ) == .pasteText,
            "prose containing a URL with attached preview image must paste text"
        )

        // Bare webpage URL (e.g. spreadsheet cell) with preview TIFF -> paste text
        try expect(
            NativeTerminalSurface.decidePaste(
                text: "https://example.com/docs/guide",
                files: [],
                hasImageData: true,
                html: nil,
                allowUpload: true
            ) == .pasteText,
            "non-image webpage URL with attached preview image must paste text"
        )

        // Multi-line text with URL + caption + preview TIFF -> paste text
        try expect(
            NativeTerminalSurface.decidePaste(
                text: "https://example.com/photo.png\nsome note",
                files: [],
                hasImageData: true,
                html: nil,
                allowUpload: true
            ) == .pasteText,
            "multi-line text with image URL and extra text must paste text"
        )

        // Spreadsheet/rich-text table containing a link ending in .png -> paste text
        try expect(
            NativeTerminalSurface.decidePaste(
                text: "https://example.com/photo.png",
                files: [],
                hasImageData: true,
                html: "<table><tr><td><a href=\"https://example.com/photo.png\">https://example.com/photo.png</a></td></tr></table>",
                allowUpload: true
            ) == .pasteText,
            "rich-text HTML link without <img> must paste text"
        )

        // Empty text + screenshot image -> upload image data
        try expect(
            NativeTerminalSurface.decidePaste(
                text: "",
                files: [],
                hasImageData: true,
                html: nil,
                allowUpload: true
            ) == .uploadImageData,
            "pure screenshot with empty text must upload image"
        )

        // Browser "Copy Image" with image extension URL -> upload image data
        try expect(
            NativeTerminalSurface.decidePaste(
                text: "https://cdn.example.com/photo.png",
                files: [],
                hasImageData: true,
                html: nil,
                allowUpload: true
            ) == .uploadImageData,
            "browser Copy Image with image URL must upload image"
        )

        // Browser "Copy Image" with extensionless CDN URL matching <img src> -> upload image data
        try expect(
            NativeTerminalSurface.decidePaste(
                text: "https://cdn.example.com/media/abc?format=webp&w=800",
                files: [],
                hasImageData: true,
                html: "<meta charset='utf-8'><img src=\"https://cdn.example.com/media/abc?format=webp&amp;w=800\"/>",
                allowUpload: true
            ) == .uploadImageData,
            "browser Copy Image with extensionless URL matching <img src> must upload image"
        )

        // Finder copy image file with filename/path/file:// text -> upload file
        for label in ["", "screenshot.png", "/tmp/screenshot.png", "file:///tmp/screenshot.png"] {
            try expect(
                NativeTerminalSurface.decidePaste(
                    text: label,
                    files: [pngFile],
                    hasImageData: true,
                    html: nil,
                    allowUpload: true
                ) == .uploadFiles([pngFile]),
                "Finder copy of image file with text '\(label)' must upload file"
            )
        }

        // Finder copy non-image file with Finder icon TIFF -> paste text (never upload icon!)
        try expect(
            NativeTerminalSurface.decidePaste(
                text: "readme.md",
                files: [mdFile],
                hasImageData: true,
                html: nil,
                allowUpload: true
            ) == .pasteText,
            "Finder copy of non-image file must never upload Finder TIFF icon"
        )
    }

    private static func testWallpaperDecodeSkipAndDefaultMode() throws {
        try expect(PanelBackgroundView.initialAppearance.mode == "solid", "initial native appearance mode must default to solid matching web default")

        let url1 = URL(fileURLWithPath: "/System/Library/Desktop Pictures/Test.heic")
        let url2 = URL(fileURLWithPath: "/System/Library/Desktop Pictures/Other.heic")
        let t1 = Date(timeIntervalSince1970: 1_700_000_000)
        let t2 = Date(timeIntervalSince1970: 1_700_000_120)

        try expect(
            PanelBackgroundView.shouldSkipWallpaperDecode(url: url1, modDate: t1, cachedURL: url1, cachedModDate: t1, hasCachedImage: true),
            "unchanged wallpaper URL and mtime must skip decode on didBecomeActive"
        )
        try expect(
            !PanelBackgroundView.shouldSkipWallpaperDecode(url: url1, modDate: t2, cachedURL: url1, cachedModDate: t1, hasCachedImage: true),
            "modified wallpaper mtime must trigger decode"
        )
        try expect(
            !PanelBackgroundView.shouldSkipWallpaperDecode(url: url2, modDate: t1, cachedURL: url1, cachedModDate: t1, hasCachedImage: true),
            "changed wallpaper URL must trigger decode"
        )
        try expect(
            !PanelBackgroundView.shouldSkipWallpaperDecode(url: url1, modDate: t1, cachedURL: url1, cachedModDate: t1, hasCachedImage: false),
            "missing cached CGImage must trigger decode"
        )
    }

    private static func testChildWindowHandlerIsolation() throws {
        try expect(
            !PanelWebView.Coordinator.childHandlerNames.contains(PanelWebView.Coordinator.nativeTerminalHandlerName),
            "child window WKUserContentController must not register nativeTerminalHandlerName"
        )
        try expect(
            PanelWebView.Coordinator.childHandlerNames.contains(PanelWebView.Coordinator.clipboardHandlerName),
            "child window WKUserContentController must retain clipboard handler"
        )
    }
}
