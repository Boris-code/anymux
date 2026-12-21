import CryptoKit
import Foundation

private struct RoamingTestFailure: Error, CustomStringConvertible {
    let description: String
}

private func expect(_ condition: @autoclosure () -> Bool, _ message: String) throws {
    if !condition() { throw RoamingTestFailure(description: message) }
}

private func pem(for der: Data) -> String {
    "-----BEGIN CERTIFICATE-----\n\(der.base64EncodedString())\n-----END CERTIFICATE-----\n"
}

@main
struct RoamingAndPinTests {
    static func main() {
        do {
            try testTLSPinHotRefreshFromCurrentJSON()
            try testTLSPinFallbackToServiceStateAndInPlaceCert()
            try testTLSPinRejectsConfinedPathTraversal()
            try testCustomHTTPSRelayURLValidation()
            try testPairingURIAndCAFingerprint()
            print("macOS roaming & TLS pin hot-refresh tests passed")
        } catch {
            fputs("macOS roaming & TLS pin test failed: \(error)\n", stderr)
            exit(1)
        }
    }

    private static func testTLSPinHotRefreshFromCurrentJSON() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        defer { try? FileManager.default.removeItem(at: root) }

        let oldDir = root.appendingPathComponent("tls/leaves/leaf-old", isDirectory: true)
        let newDir = root.appendingPathComponent("tls/leaves/leaf-new", isDirectory: true)
        try FileManager.default.createDirectory(at: oldDir, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: newDir, withIntermediateDirectories: true)

        let oldDER = Data([0x30, 0x82, 0x01, 0x01, 0xAA, 0xBB])
        let newDER = Data([0x30, 0x82, 0x01, 0x02, 0xCC, 0xDD])
        let forgedDER = Data([0x30, 0x82, 0x01, 0x03, 0xEE, 0xFF])

        let oldCert = oldDir.appendingPathComponent("cert.pem")
        let newCert = newDir.appendingPathComponent("cert.pem")
        try pem(for: oldDER).write(to: oldCert, atomically: true, encoding: .utf8)
        try pem(for: newDER).write(to: newCert, atomically: true, encoding: .utf8)

        let currentJSON = root.appendingPathComponent("tls/current.json")
        let payload = try JSONSerialization.data(withJSONObject: ["cert": newCert.path, "key": newDir.appendingPathComponent("key.pem").path])
        try payload.write(to: currentJSON)

        // Even when endpoint.certificatePath still points to leaf-old, pin refresher resolves leaf-new via tls/current.json.
        let latest = PanelTLSPinRefresher.latestCertificateDER(certificatePath: oldCert.path, dataDirectory: nil, fallback: oldDER)
        try expect(latest == newDER, "latestCertificateDER must follow rotated tls/current.json leaf")

        let refreshed = PanelTLSPinRefresher.refreshedCertificateDER(matching: newDER, certificatePath: oldCert.path, dataDirectory: nil)
        try expect(refreshed == newDER, "refreshedCertificateDER must accept rotated server leaf from tls/current.json")

        let transitionOld = PanelTLSPinRefresher.refreshedCertificateDER(matching: oldDER, certificatePath: oldCert.path, dataDirectory: nil)
        try expect(transitionOld == oldDER, "refreshedCertificateDER must still accept previous leaf during reload window")

        let rejected = PanelTLSPinRefresher.refreshedCertificateDER(matching: forgedDER, certificatePath: oldCert.path, dataDirectory: nil)
        try expect(rejected == nil, "refreshedCertificateDER must reject unknown server certificates")
    }

    private static func testTLSPinFallbackToServiceStateAndInPlaceCert() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        defer { try? FileManager.default.removeItem(at: root) }

        let leafDir = root.appendingPathComponent("tls/leaves/leaf-state", isDirectory: true)
        try FileManager.default.createDirectory(at: leafDir, withIntermediateDirectories: true)

        let stateDER = Data([0x30, 0x04, 0x11, 0x22, 0x33, 0x44])
        let stateCert = leafDir.appendingPathComponent("cert.pem")
        try pem(for: stateDER).write(to: stateCert, atomically: true, encoding: .utf8)

        let serviceState = root.appendingPathComponent("service-state.json")
        let stateData = try JSONSerialization.data(withJSONObject: ["tlsCertificate": stateCert.path])
        try stateData.write(to: serviceState)

        let missingInitial = root.appendingPathComponent("tls/leaves/leaf-gone/cert.pem").path
        let fromState = PanelTLSPinRefresher.refreshedCertificateDER(matching: stateDER, certificatePath: missingInitial, dataDirectory: root)
        try expect(fromState == stateDER, "refreshedCertificateDER must fall back to service-state.json when tls/current.json is absent")

        // Source-install in-place overwrite at <configDir>/tls/cert.pem
        let sourceCert = root.appendingPathComponent("tls/cert.pem")
        let sourceDER = Data([0x30, 0x04, 0x55, 0x66, 0x77, 0x88])
        try pem(for: sourceDER).write(to: sourceCert, atomically: true, encoding: .utf8)
        let fromSource = PanelTLSPinRefresher.refreshedCertificateDER(matching: sourceDER, certificatePath: sourceCert.path, dataDirectory: nil)
        try expect(fromSource == sourceDER, "refreshedCertificateDER must reload in-place cert.pem updates")
    }

    private static func testTLSPinRejectsConfinedPathTraversal() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        let outside = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        defer {
            try? FileManager.default.removeItem(at: root)
            try? FileManager.default.removeItem(at: outside)
        }

        let oldDir = root.appendingPathComponent("tls/leaves/leaf-old", isDirectory: true)
        try FileManager.default.createDirectory(at: oldDir, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: outside, withIntermediateDirectories: true)

        let outsideDER = Data([0x30, 0x03, 0xDE, 0xAD, 0xBE])
        let outsideCert = outside.appendingPathComponent("evil.pem")
        try pem(for: outsideDER).write(to: outsideCert, atomically: true, encoding: .utf8)

        let currentJSON = root.appendingPathComponent("tls/current.json")
        let poisoned = try JSONSerialization.data(withJSONObject: ["cert": outsideCert.path])
        try poisoned.write(to: currentJSON)

        let matched = PanelTLSPinRefresher.refreshedCertificateDER(
            matching: outsideDER,
            certificatePath: oldDir.appendingPathComponent("cert.pem").path,
            dataDirectory: root
        )
        try expect(matched == nil, "tls/current.json paths escaping tls/ directory must be rejected")
    }

    private static func testCustomHTTPSRelayURLValidation() throws {
        try expect(
            DesktopRemotePairing.normalizedRelayURL("https://relay.example.com/anymux") == "https://relay.example.com/anymux/",
            "custom HTTPS domain relay URL must be accepted and normalized with trailing slash"
        )
        try expect(
            DesktopRemotePairing.normalizedRelayURL("https://panel.my-domain.org:8443/jump/") == "https://panel.my-domain.org:8443/jump/",
            "custom HTTPS domain with explicit port must be accepted"
        )
        try expect(
            DesktopRemotePairing.normalizedRelayURL("https://example.github.io/panel") == "https://example.github.io/panel/",
            "GitHub Pages relay URL must remain accepted"
        )
        try expect(DesktopRemotePairing.isValidOptionalRelayURL("   "), "empty optional relay URL must be valid")

        let rejected = [
            "http://relay.example.com/",
            "javascript:alert(1)",
            "https://user:pass@relay.example.com/",
            "https://relay.example.com/?token=secret",
            "https://relay.example.com/#store=abc",
            "not a url",
        ]
        for url in rejected {
            try expect(DesktopRemotePairing.normalizedRelayURL(url) == nil, "unsafe relay URL must be rejected: \(url)")
            try expect(!DesktopRemotePairing.isValidOptionalRelayURL(url), "optional validator must reject unsafe URL: \(url)")
        }
    }

    private static func testPairingURIAndCAFingerprint() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let caDER = Data([0x30, 0x05, 0x01, 0x02, 0x03, 0x04, 0x05])
        let caFile = dir.appendingPathComponent("ca.crt")
        try pem(for: caDER).write(to: caFile, atomically: true, encoding: .utf8)

        let expectedFP = SHA256.hash(data: caDER).map { String(format: "%02X", $0) }.joined(separator: ":")
        let actualFP = DesktopRemotePairing.caFingerprint(atPath: caFile.path)
        try expect(actualFP == expectedFP, "CA SHA-256 fingerprint mismatch")
        try expect(DesktopRemotePairing.caFingerprint(atPath: dir.appendingPathComponent("missing.crt").path) == nil, "missing CA must return nil")

        let uri = DesktopRemotePairing.pairingURI(
            lanEndpoint: "https://192.168.1.10:17681/",
            port: 17681,
            duckdnsDomain: "My-Workbench.duckdns.org.",
            caFingerprint: actualFP
        )
        try expect(uri != nil, "valid LAN endpoint must produce pairing URI")
        let comps = URLComponents(string: uri!)
        try expect(comps?.scheme == "anymux" && comps?.host == "connect", "pairing URI scheme/host mismatch")
        let query = Dictionary(uniqueKeysWithValues: (comps?.queryItems ?? []).map { ($0.name, $0.value ?? "") })
        try expect(query["ip"] == "192.168.1.10", "pairing URI ip mismatch")
        try expect(query["port"] == "17681", "pairing URI port mismatch")
        try expect(query["dns"] == "my-workbench", "pairing URI dns must be normalized without .duckdns.org")
        try expect(query["fp"] == expectedFP, "pairing URI fp mismatch")

        let minimalURI = DesktopRemotePairing.pairingURI(
            lanEndpoint: "https://10.0.0.8:7681/",
            port: 7681,
            duckdnsDomain: nil,
            caFingerprint: nil
        )
        try expect(minimalURI == "anymux://connect?ip=10.0.0.8&port=7681", "minimal pairing URI should omit empty dns, fp, and allow")

        let cidrURI = DesktopRemotePairing.pairingURI(
            lanEndpoint: "https://198.51.100.20:17681/",
            port: 17681,
            duckdnsDomain: "mybox",
            caFingerprint: actualFP,
            allowCidrs: [" 198.51.100.0/24 ", "", "203.0.0.0/8"]
        )
        try expect(cidrURI != nil, "pairing URI with allowCidrs must succeed")
        let cidrComps = URLComponents(string: cidrURI!)
        let cidrQuery = Dictionary(uniqueKeysWithValues: (cidrComps?.queryItems ?? []).map { ($0.name, $0.value ?? "") })
        try expect(cidrQuery["ip"] == "198.51.100.20", "cidr pairing URI ip mismatch")
        try expect(cidrQuery["allow"] == "198.51.100.0/24,203.0.0.0/8", "cidr pairing URI allow mismatch")

        try expect(
            DesktopRemotePairing.pairingURI(lanEndpoint: nil, port: 7681, duckdnsDomain: "box", caFingerprint: nil) == nil,
            "missing LAN endpoint must not synthesize pairing URI"
        )
    }
}
