package com.anymux.app;

import org.junit.Test;
import java.net.URLEncoder;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import static org.junit.Assert.*;

public class PairingUriTest {
    @Test public void parsesFullStructuredPairingUri() {
        ConnectionConfig cfg = PairingUri.parseInput(
            "anymux://connect?ip=192.168.1.42&port=17681&dns=mybox&fp=aa:bb:cc:dd:11:22:33:44"
        );
        assertEquals(ConnectionConfig.Mode.BUILTIN, cfg.mode);
        assertEquals("https://192.168.1.42:17681/", cfg.lanUrl);
        assertEquals("mybox.duckdns.org", cfg.duckdnsDomain);
        assertEquals(17681, cfg.panelPort);
        assertEquals("AA:BB:CC:DD:11:22:33:44", cfg.caFingerprint);
        assertEquals("", cfg.externalRelayUrl);
        assertEquals(PanelEndpoint.BUILTIN_RELAY_URL, cfg.entryUrl());
    }

    @Test public void parsesPairingUriWithFullFqdnAndOptionalRelay() throws Exception {
        String encodedRelay = URLEncoder.encode("https://example.github.io/relay/", "UTF-8");
        ConnectionConfig cfg = PairingUri.parseInput(
            "anymux://connect?dns=example.duckdns.org&port=7681&relay=" + encodedRelay
        );
        assertEquals(ConnectionConfig.Mode.BUILTIN, cfg.mode);
        assertEquals("", cfg.lanUrl);
        assertEquals("example.duckdns.org", cfg.duckdnsDomain);
        assertEquals(7681, cfg.panelPort);
        assertEquals("https://example.github.io/relay/", cfg.externalRelayUrl);
    }

    @Test public void parsesPairingUriWithOnlyExternalRelayAsExternalMode() throws Exception {
        String encodedRelay = URLEncoder.encode("https://example.github.io/panel/", "UTF-8");
        ConnectionConfig cfg = PairingUri.parseInput(
            "anymux://connect?relay=" + encodedRelay
        );
        assertEquals(ConnectionConfig.Mode.EXTERNAL, cfg.mode);
        assertEquals("https://example.github.io/panel/", cfg.externalRelayUrl);
        assertEquals("https://example.github.io/panel/", cfg.entryUrl());
    }

    @Test public void parsesDirectLanUrlsBareIpsAndBareDuckdnsConvenienceInputs() {
        ConnectionConfig direct = PairingUri.parseInput("https://192.168.1.10:7681/");
        assertTrue(direct.isBuiltin());
        assertEquals("https://192.168.1.10:7681/", direct.lanUrl);
        assertEquals(7681, direct.panelPort);

        ConnectionConfig bareIp = PairingUri.parseInput("10.0.0.8:8443");
        assertTrue(bareIp.isBuiltin());
        assertEquals("https://10.0.0.8:8443/", bareIp.lanUrl);
        assertEquals(8443, bareIp.panelPort);

        ConnectionConfig bareIpDefaultPort = PairingUri.parseInput("100.64.2.5");
        assertTrue(bareIpDefaultPort.isBuiltin());
        assertEquals("https://100.64.2.5:7681/", bareIpDefaultPort.lanUrl);
        assertEquals(7681, bareIpDefaultPort.panelPort);

        ConnectionConfig bareDns = PairingUri.parseInput("mybox.duckdns.org");
        assertTrue(bareDns.isBuiltin());
        assertEquals("mybox.duckdns.org", bareDns.duckdnsDomain);
        assertEquals(7681, bareDns.panelPort);

        ConnectionConfig legacyExternal = PairingUri.parseInput("https://example.github.io/panel/");
        assertEquals(ConnectionConfig.Mode.EXTERNAL, legacyExternal.mode);
        assertEquals("https://example.github.io/panel/", legacyExternal.externalRelayUrl);
    }

    @Test public void rejectsInvalidPairingUrisAndUnsafeIps() {
        String[] invalid = {
            "",
            "anymux://other?ip=192.168.1.10",
            "anymux://user:pass@connect?ip=192.168.1.10",
            "anymux://connect?ip=192.168.1.10#frag",
            "anymux://connect?ip=8.8.8.8",
            "anymux://connect?ip=010.0.0.1",
            "anymux://connect?ip=127.0.0.1",
            "anymux://connect?port=0&ip=192.168.1.10",
            "anymux://connect?port=70000&ip=192.168.1.10",
            "anymux://connect?dns=bad_domain",
            "anymux://connect?relay=http://example.github.io/panel/",
            "anymux://connect?fp=not-hex!!",
            "anymux://connect",
            "javascript:alert(1)",
            "file:///etc/hosts",
            "8.8.8.8:7681",
        };
        for (String input : invalid) {
            try {
                PairingUri.parseInput(input);
                fail("Should have rejected invalid input: " + input);
            } catch (IllegalArgumentException expected) {
                // expected
            }
        }
    }

    @Test public void parsesPairingUriWithCustomAllowCidrsAndBareCorporateLanInputs() throws Exception {
        PairingUri parsed = PairingUri.parse(
            "anymux://connect?ip=198.51.100.10&port=7681&dns=mybox&allow=198.51.100.0/24"
        );
        assertEquals(ConnectionConfig.Mode.BUILTIN, parsed.mode);
        assertEquals("https://198.51.100.10:7681/", parsed.lanUrl);
        assertEquals("mybox.duckdns.org", parsed.duckdnsDomain);
        assertEquals(7681, parsed.panelPort);
        assertEquals(Collections.singletonList("198.51.100.0/24"), parsed.allowCidrs);

        String encodedAllow = URLEncoder.encode("198.51.100.42/24,203.0.0.0/8", "UTF-8");
        ConnectionConfig multiCfg = PairingUri.parseInput(
            "anymux://connect?ip=203.0.113.5&port=8443&dns=mybox&allow=" + encodedAllow
        );
        assertEquals(ConnectionConfig.Mode.BUILTIN, multiCfg.mode);
        assertEquals("https://203.0.113.5:8443/", multiCfg.lanUrl);
        assertEquals(Arrays.asList("198.51.100.0/24", "203.0.0.0/8"), multiCfg.allowCidrs);

        // Bare corporate IP & direct HTTPS URL succeed when existingAllowCidrs covers them.
        List<String> existing = Collections.singletonList("198.51.100.0/24");
        PairingUri bare = PairingUri.parse("198.51.100.10:7681", existing);
        assertEquals(ConnectionConfig.Mode.BUILTIN, bare.mode);
        assertEquals("https://198.51.100.10:7681/", bare.lanUrl);
        assertTrue(bare.allowCidrs.isEmpty());

        PairingUri directHttps = PairingUri.parse("https://198.51.100.10:7681/", existing);
        assertEquals(ConnectionConfig.Mode.BUILTIN, directHttps.mode);
        assertEquals("https://198.51.100.10:7681/", directHttps.lanUrl);

        // Without existingAllowCidrs, bare/direct corporate LAN IP is rejected.
        for (String uncovered : new String[]{"198.51.100.10:7681", "https://198.51.100.10:7681/"}) {
            try {
                PairingUri.parse(uncovered);
                fail("Should reject uncovered corporate IP: " + uncovered);
            } catch (IllegalArgumentException expected) {
                // expected
            }
        }
    }

    @Test public void rejectsInvalidOrDangerousAllowCidrsInPairingUri() {
        String[] invalidAllowUris = {
            "anymux://connect?ip=198.51.100.10&allow=198.0.0.0/7",
            "anymux://connect?ip=203.0.113.5&allow=203.0.0.0/7",
            "anymux://connect?ip=192.168.1.10&allow=0.0.0.0/8",
            "anymux://connect?ip=192.168.1.10&allow=127.0.0.0/8",
            "anymux://connect?ip=192.168.1.10&allow=169.254.0.0/16",
            "anymux://connect?ip=192.168.1.10&allow=224.0.0.0/4",
            "anymux://connect?ip=192.168.1.10&allow=not-a-cidr",
            "anymux://connect?ip=198.51.100.10&allow=203.0.0.0/8",
            "anymux://connect?ip=198.51.100.10&allow=127.0.0.0/8&allow=198.51.100.0/24",
            "anymux://connect?allow=198.51.100.0/24",
        };
        for (String uri : invalidAllowUris) {
            try {
                PairingUri.parse(uri);
                fail("Should have rejected invalid/dangerous allow= URI: " + uri);
            } catch (IllegalArgumentException expected) {
                // expected
            }
        }
    }
}
