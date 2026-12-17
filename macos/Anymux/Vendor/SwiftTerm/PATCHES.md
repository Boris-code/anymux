# Vendored SwiftTerm Patches

Upstream base: `SwiftTerm 1.20.0` (`5d14406844143538cd8f8851d2d8a67c1fe443e5`).

## Packaging Changes

- Stripped `Tests`, `TerminalApp`, `Tools`, `Benchmarks`, `Docs`, `Plugins`, and auxiliary executable targets (`SwiftTermFuzz`, `Termcast`, `SwiftTermBuildInfoGenerator`, `SwiftTermBuildInfoPlugin`) to keep the vendored package minimal and plugin-free.
- Added static `Sources/SwiftTerm/SwiftTermBuildInfo.swift` (`v1.20.0-anymux`).

## Applied Patches

1. **Process-wide `SharedMetalContext`** (`Apple/Metal/SharedMetalContext.swift`, `Apple/Metal/MetalTerminalRenderer.swift`, `Mac/MacTerminalView.swift`):
   - Shares the `MTLCommandQueue`, `MTLLibrary`, 6 render pipelines, `MTLSamplerState`, `MTKTextureLoader`, `ShaperCache(maxEntries: 4096)`, `grayscaleAtlas`, `colorAtlas`, `glyphCache`, `scaledFontCache`, and `customGlyphCache` across all `MetalTerminalRenderer` instances keyed by `(deviceRegistryID, pixelFormat)`.
   - Tracks `atlasEpoch` in `SharedMetalContext` and invalidates per-renderer `rowCache` in `buildDrawData(scale:)` whenever another renderer resizes or resets a shared atlas.
   - Exposes `TerminalView.metalSharedContextIdentifier` and `TerminalView.warmSharedMetalContext(pixelFormat:)`.

2. **120Hz ProMotion `CADisplayLink` pacing** (`Apple/AppleTerminalView.swift`, `Mac/MacTerminalView.swift`):
   - Replaces the hardcoded 60Hz (`16670000` ns) `DispatchQueue.main.asyncAfter` throttle in `queuePendingDisplay()` and `queueMetalDisplay()` on macOS with `scheduleDisplaySync()`.
   - Uses `NSView.displayLink(target:selector:)` on macOS 14+ when attached to a window, and falls back to `window?.screen?.maximumFramesPerSecond ?? 60` pacing otherwise.
   - Cleans up the display link in `viewWillMove(toWindow:)` and `deinit`, preserving pending offscreen flushes when detaching from a window.

3. **Offscreen `captureMetalSnapshot()` & `metalPresentsWithTransaction`** (`Apple/Metal/MetalTerminalRenderer.swift`, `Mac/MacTerminalView.swift`):
   - Adds `MetalTerminalRenderer.captureSnapshot(for:)` rendering into an offscreen `.bgra8Unorm` `MTLTexture` while preserving `mtkView.framebufferOnly = true`, waiting for any in-flight `lastSubmittedCommandBuffer` before reusing `bufferPool`, and returning a `CGImage`.
   - Extracts `encodeDrawData(_:viewport:into:)` shared between `draw(in:)` and `captureSnapshot(for:)`.
   - Exposes `TerminalView.captureMetalSnapshot()` and `TerminalView.metalPresentsWithTransaction`.
