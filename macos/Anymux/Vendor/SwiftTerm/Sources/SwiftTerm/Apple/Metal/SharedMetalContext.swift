#if os(macOS) || os(iOS) || os(visionOS)
import CoreText
import Foundation
import Metal
import MetalKit

final class SharedMetalContext {
    private struct Key: Hashable {
        let deviceRegistryID: UInt64
        let pixelFormat: UInt
    }

    private static let lock = NSLock()
    private static var cache: [Key: SharedMetalContext] = [:]

    static func shared(for device: MTLDevice, pixelFormat: MTLPixelFormat) throws -> SharedMetalContext {
        let key = Key(deviceRegistryID: device.registryID, pixelFormat: pixelFormat.rawValue)
        lock.lock()
        defer { lock.unlock() }
        if let existing = cache[key] {
            return existing
        }
        let created = try SharedMetalContext(device: device, pixelFormat: pixelFormat)
        cache[key] = created
        return created
    }

    let device: MTLDevice
    let pixelFormat: MTLPixelFormat
    let commandQueue: MTLCommandQueue
    let library: MTLLibrary
    let textPipeline: MTLRenderPipelineState
    let textGrayPipeline: MTLRenderPipelineState
    let colorPipeline: MTLRenderPipelineState
    let cellTextPipeline: MTLRenderPipelineState
    let cellTextGrayPipeline: MTLRenderPipelineState
    let cellColorPipeline: MTLRenderPipelineState
    let sampler: MTLSamplerState
    let textureLoader: MTKTextureLoader
    let shaperCache = MetalTerminalRenderer.ShaperCache(maxEntries: 4096)
    let grayscaleAtlas: GlyphAtlas
    let colorAtlas: GlyphAtlas
    var glyphCache: [GlyphKey: GlyphEntry] = [:]
    var scaledFontCache: [GlyphKey: CTFont] = [:]
    var customGlyphCache: [CustomGlyphKey: CustomGlyphEntry] = [:]
    var atlasEpoch: UInt64 = 0

    private init(device: MTLDevice, pixelFormat: MTLPixelFormat) throws {
        self.device = device
        self.pixelFormat = pixelFormat
        guard let commandQueue = device.makeCommandQueue() else {
            throw MetalError.commandQueueUnavailable
        }
        self.commandQueue = commandQueue
        self.textureLoader = MTKTextureLoader(device: device)
        guard let grayscaleAtlas = GlyphAtlas(device: device,
                                              maxSize: GlyphAtlas.recommendedMaxSize(device: device, format: .grayscale),
                                              format: .grayscale),
              let colorAtlas = GlyphAtlas(device: device,
                                          maxSize: GlyphAtlas.recommendedMaxSize(device: device, format: .bgra),
                                          format: .bgra) else {
            throw MetalError.atlasUnavailable
        }
        self.grayscaleAtlas = grayscaleAtlas
        self.colorAtlas = colorAtlas

        let library = try MetalTerminalRenderer.makeLibrary(device: device)
        self.library = library

        guard let textPipeline = MetalTerminalRenderer.makeTextPipeline(device: device,
                                                                        library: library,
                                                                        pixelFormat: pixelFormat,
                                                                        vertexName: "terminal_text_vertex",
                                                                        fragmentName: "terminal_text_fragment"),
              let textGrayPipeline = MetalTerminalRenderer.makeTextPipeline(device: device,
                                                                            library: library,
                                                                            pixelFormat: pixelFormat,
                                                                            vertexName: "terminal_text_vertex",
                                                                            fragmentName: "terminal_text_fragment_gray"),
              let cellTextPipeline = MetalTerminalRenderer.makeTextPipeline(device: device,
                                                                            library: library,
                                                                            pixelFormat: pixelFormat,
                                                                            vertexName: "terminal_cell_text_vertex",
                                                                            fragmentName: "terminal_text_fragment"),
              let cellTextGrayPipeline = MetalTerminalRenderer.makeTextPipeline(device: device,
                                                                                library: library,
                                                                                pixelFormat: pixelFormat,
                                                                                vertexName: "terminal_cell_text_vertex",
                                                                                fragmentName: "terminal_text_fragment_gray"),
              let colorPipeline = MetalTerminalRenderer.makeColorPipeline(device: device,
                                                                          library: library,
                                                                          pixelFormat: pixelFormat,
                                                                          vertexName: "terminal_color_vertex",
                                                                          fragmentName: "terminal_color_fragment"),
              let cellColorPipeline = MetalTerminalRenderer.makeColorPipeline(device: device,
                                                                              library: library,
                                                                              pixelFormat: pixelFormat,
                                                                              vertexName: "terminal_cell_color_vertex",
                                                                              fragmentName: "terminal_color_fragment") else {
            throw MetalError.pipelineCreationFailed("text/color/cell")
        }
        self.textPipeline = textPipeline
        self.textGrayPipeline = textGrayPipeline
        self.colorPipeline = colorPipeline
        self.cellTextPipeline = cellTextPipeline
        self.cellTextGrayPipeline = cellTextGrayPipeline
        self.cellColorPipeline = cellColorPipeline

        let samplerDesc = MTLSamplerDescriptor()
        samplerDesc.minFilter = .linear
        samplerDesc.magFilter = .linear
        samplerDesc.sAddressMode = .clampToEdge
        samplerDesc.tAddressMode = .clampToEdge
        guard let sampler = device.makeSamplerState(descriptor: samplerDesc) else {
            throw MetalError.samplerUnavailable
        }
        self.sampler = sampler
    }
}
#endif
