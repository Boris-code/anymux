package com.anymux.app;

import org.junit.Test;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.Map;
import static org.junit.Assert.*;

public class ConnectionConfigTest {
    private static final class MemoryStore implements ConnectionConfig.KeyValueStore {
        final Map<String, Object> data = new HashMap<>();

        @Override public String getString(String key, String defValue) {
            Object v = data.get(key);
            return v instanceof String ? (String) v : defValue;
        }
        @Override public int getInt(String key, int defValue) {
            Object v = data.get(key);
            return v instanceof Integer ? (Integer) v : defValue;
        }
        @Override public boolean contains(String key) { return data.containsKey(key); }
        @Override public void putString(String key, String value) { data.put(key, value); }
        @Override public void putInt(String key, int value) { data.put(key, value); }
    }

    @Test public void migratesLegacyDirectLanEndpointToBuiltinMode() {
        MemoryStore store = new MemoryStore();
        store.putString(ConnectionConfig.KEY_LEGACY_ENDPOINT, "https://192.168.1.25:7681/");

        ConnectionConfig loaded = ConnectionConfig.load(store);
        assertEquals(ConnectionConfig.Mode.BUILTIN, loaded.mode);
        assertTrue(loaded.isConfigured());
        assertEquals("https://192.168.1.25:7681/", loaded.lanUrl);
        assertEquals(7681, loaded.panelPort);
        assertEquals(PanelEndpoint.BUILTIN_RELAY_URL, loaded.entryUrl());
        assertEquals("builtin", store.getString(ConnectionConfig.KEY_MODE, ""));
    }

    @Test public void migratesLegacyExternalRelayEndpointWithoutBreakingExistingUsers() {
        MemoryStore store = new MemoryStore();
        store.putString(ConnectionConfig.KEY_LEGACY_ENDPOINT, "https://example.github.io/panel/");

        ConnectionConfig loaded = ConnectionConfig.load(store);
        assertEquals(ConnectionConfig.Mode.EXTERNAL, loaded.mode);
        assertTrue(loaded.isConfigured());
        assertEquals("https://example.github.io/panel/", loaded.externalRelayUrl);
        assertEquals("https://example.github.io/panel/", loaded.entryUrl());
        assertEquals("https://example.github.io/panel/", loaded.browserFallbackUrl());
    }

    @Test public void persistsAndReloadsStructuredConfigAndUpdatesLastLanUrl() {
        MemoryStore store = new MemoryStore();
        ConnectionConfig initial = ConnectionConfig.fromFormInputs(
            "192.168.1.10:7681",
            "mybox",
            "7681",
            "",
            "AA:BB:CC:DD"
        );
        initial.save(store);

        ConnectionConfig reloaded = ConnectionConfig.load(store);
        assertTrue(reloaded.isBuiltin());
        assertEquals("https://192.168.1.10:7681/", reloaded.lanUrl);
        assertEquals("mybox.duckdns.org", reloaded.duckdnsDomain);
        assertEquals(7681, reloaded.panelPort);
        assertEquals("AA:BB:CC:DD", reloaded.caFingerprint);
        assertEquals("https://192.168.1.10:7681/", reloaded.browserFallbackUrl());

        ConnectionConfig updated = reloaded.withLastLanUrl("https://10.0.0.15:7681/");
        assertEquals("https://10.0.0.15:7681/", updated.lanUrl);
        assertEquals("mybox.duckdns.org", updated.duckdnsDomain);

        // Public/octal IPs must never overwrite saved LAN URL.
        assertSame(updated, updated.withLastLanUrl("https://8.8.8.8:7681/"));
        assertSame(updated, updated.withLastLanUrl("https://010.0.0.1:7681/"));
    }

    @Test public void generatesSafeStartScriptsForBuiltinAndPanelOrigins() {
        ConnectionConfig cfg = new ConnectionConfig(
            ConnectionConfig.Mode.BUILTIN,
            "https://192.168.1.20:7681/",
            "box.duckdns.org",
            7681,
            "11:22:33:44",
            ""
        );

        String relayScript = cfg.buildBuiltinRelayStartScript("misty-ink", true, "FF:EE:DD:CC");
        assertTrue(relayScript.contains("window.PANEL_RELAY_CONFIG={builtin:true"));
        assertTrue(relayScript.contains("name:\"box.duckdns.org\""));
        assertTrue(relayScript.contains("port:7681"));
        assertTrue(relayScript.contains("lastUrl:\"https://192.168.1.20:7681/\""));
        assertTrue(relayScript.contains("hasBundledCa:true"));
        assertTrue(relayScript.contains("caFingerprint:\"11:22:33:44\""));

        String panelScript = cfg.buildPanelStartScript("misty-ink");
        assertTrue(panelScript.contains("window.__anymuxBuiltinRelay=\"https://appassets.androidplatform.net/relay/index.html\""));

        ConnectionConfig external = new ConnectionConfig(
            ConnectionConfig.Mode.EXTERNAL, "", "", 7681, "", "https://example.github.io/panel/"
        );
        String extPanelScript = external.buildPanelStartScript("aurora-starlight");
        assertFalse(extPanelScript.contains("__anymuxBuiltinRelay"));
    }

    @Test public void manualBuiltinUpdateRejectsPublicIpsAndAllowsDuckdnsOnly() {
        ConnectionConfig base = ConnectionConfig.empty();
        ConnectionConfig dnsOnly = base.withManualBuiltinUpdate("", "mybox", 8443, "");
        assertEquals("mybox.duckdns.org", dnsOnly.duckdnsDomain);
        assertEquals(8443, dnsOnly.panelPort);
        assertEquals("", dnsOnly.lanUrl);

        try {
            base.withManualBuiltinUpdate("https://8.8.8.8:7681/", "", 7681, "");
            fail("Must reject public IP in saveConnectionConfig");
        } catch (IllegalArgumentException expected) {
            // expected
        }
    }

    @Test public void persistsReloadsAndInjectsAllowCidrsIntoRelayConfig() {
        MemoryStore store = new MemoryStore();
        ConnectionConfig initial = ConnectionConfig.fromFormInputs(
            ConnectionConfig.Mode.BUILTIN,
            "https://198.51.100.10:7681/",
            "mybox",
            "7681",
            "198.51.100.0/24，203.0.0.0/8",
            "https://example.github.io/panel/",
            "AA:BB:CC:DD"
        );
        // Explicitly choosing BUILTIN clears stale externalRelayUrl.
        assertEquals(ConnectionConfig.Mode.BUILTIN, initial.mode);
        assertEquals("", initial.externalRelayUrl);
        assertEquals("https://198.51.100.10:7681/", initial.lanUrl);
        assertEquals(Arrays.asList("198.51.100.0/24", "203.0.0.0/8"), initial.allowCidrs);
        initial.save(store);

        assertEquals("198.51.100.0/24,203.0.0.0/8", store.getString(ConnectionConfig.KEY_ALLOW_CIDRS, ""));

        ConnectionConfig reloaded = ConnectionConfig.load(store);
        assertEquals(ConnectionConfig.Mode.BUILTIN, reloaded.mode);
        assertEquals("https://198.51.100.10:7681/", reloaded.lanUrl);
        assertEquals("198.51.100.10", reloaded.allowedDirectHost());
        assertEquals(Arrays.asList("198.51.100.0/24", "203.0.0.0/8"), reloaded.allowCidrs);

        // withLastLanUrl honors allowCidrs and preserves them.
        ConnectionConfig moved = reloaded.withLastLanUrl("https://203.0.113.5:7681/");
        assertEquals("https://203.0.113.5:7681/", moved.lanUrl);
        assertEquals(Arrays.asList("198.51.100.0/24", "203.0.0.0/8"), moved.allowCidrs);
        assertSame(moved, moved.withLastLanUrl("https://8.8.8.8:7681/"));

        // PANEL_RELAY_CONFIG includes allowCidrs JSON array.
        String relayScript = reloaded.buildBuiltinRelayStartScript("misty-ink", true, "");
        assertTrue(relayScript.contains("window.PANEL_RELAY_CONFIG={builtin:true"));
        assertTrue(relayScript.contains("allowCidrs:[\"198.51.100.0/24\",\"203.0.0.0/8\"]"));
    }

    @Test public void applyPairingUriUpgradesLegacyExternalToBuiltinAndHandlesAllowCidrs() {
        ConnectionConfig legacyExternal = new ConnectionConfig(
            ConnectionConfig.Mode.EXTERNAL,
            "",
            "",
            7681,
            "11:22:33:44",
            "https://example.github.io/panel/"
        );

        PairingUri qr = PairingUri.parse(
            "anymux://connect?ip=198.51.100.10&port=7681&dns=mybox&allow=198.51.100.0/24"
        );
        ConnectionConfig upgraded = legacyExternal.applyPairingUri(qr);
        assertEquals(ConnectionConfig.Mode.BUILTIN, upgraded.mode);
        assertEquals("https://198.51.100.10:7681/", upgraded.lanUrl);
        assertEquals("mybox.duckdns.org", upgraded.duckdnsDomain);
        assertEquals(7681, upgraded.panelPort);
        assertEquals("11:22:33:44", upgraded.caFingerprint);
        assertEquals("", upgraded.externalRelayUrl);
        assertEquals(Collections.singletonList("198.51.100.0/24"), upgraded.allowCidrs);
        assertEquals(PanelEndpoint.BUILTIN_RELAY_URL, upgraded.entryUrl());

        // Pasting a bare corporate IP keeps existing allowCidrs.
        PairingUri bare = PairingUri.parse("198.51.100.20:8443", upgraded.allowCidrs);
        ConnectionConfig updatedBare = upgraded.applyPairingUri(bare);
        assertEquals(ConnectionConfig.Mode.BUILTIN, updatedBare.mode);
        assertEquals("https://198.51.100.20:8443/", updatedBare.lanUrl);
        assertEquals(8443, updatedBare.panelPort);
        assertEquals(Collections.singletonList("198.51.100.0/24"), updatedBare.allowCidrs);

        // Scanning a new QR with updated allow= replaces stored allowCidrs.
        PairingUri switched = PairingUri.parse(
            "anymux://connect?ip=203.0.113.5&port=7681&dns=mybox&allow=203.0.0.0/8"
        );
        ConnectionConfig updatedSwitched = updatedBare.applyPairingUri(switched);
        assertEquals(Collections.singletonList("203.0.0.0/8"), updatedSwitched.allowCidrs);
        assertEquals("https://203.0.113.5:7681/", updatedSwitched.lanUrl);
    }

    @Test public void manualBuiltinUpdateAcceptsAndValidatesIncomingAllowCidrs() {
        ConnectionConfig base = ConnectionConfig.empty();
        ConnectionConfig updated = base.withManualBuiltinUpdate(
            "https://198.51.100.10:7681/",
            "mybox",
            7681,
            "",
            Collections.singletonList("198.51.100.0/24")
        );
        assertEquals("https://198.51.100.10:7681/", updated.lanUrl);
        assertEquals("mybox.duckdns.org", updated.duckdnsDomain);
        assertEquals(Collections.singletonList("198.51.100.0/24"), updated.allowCidrs);

        // Subsequent manual update without allowCidrs preserves existing allowCidrs.
        ConnectionConfig kept = updated.withManualBuiltinUpdate(
            "https://198.51.100.25:7681/",
            "mybox",
            7681,
            "",
            null
        );
        assertEquals("https://198.51.100.25:7681/", kept.lanUrl);
        assertEquals(Collections.singletonList("198.51.100.0/24"), kept.allowCidrs);

        // Rejects dangerous CIDRs in manual update or form input.
        try {
            base.withManualBuiltinUpdate(
                "https://192.168.1.10:7681/",
                "",
                7681,
                "",
                Collections.singletonList("127.0.0.0/8")
            );
            fail("Must reject forbidden CIDR in manual update");
        } catch (IllegalArgumentException expected) {
            // expected
        }
        try {
            ConnectionConfig.fromFormInputs(
                ConnectionConfig.Mode.EXTERNAL,
                "",
                "",
                "7681",
                "203.0.0.0/7",
                "https://example.github.io/panel/",
                ""
            );
            fail("Must reject /7 CIDR in form input");
        } catch (IllegalArgumentException expected) {
            // expected
        }

        // Switching to EXTERNAL mode preserves valid allowCidrs for WebView redirects.
        ConnectionConfig extWithCidr = ConnectionConfig.fromFormInputs(
            ConnectionConfig.Mode.EXTERNAL,
            "https://192.168.1.10:7681/",
            "mybox",
            "7681",
            "198.51.100.0/24",
            "https://example.github.io/panel/",
            "AA:BB:CC:DD"
        );
        assertEquals(ConnectionConfig.Mode.EXTERNAL, extWithCidr.mode);
        assertEquals("https://example.github.io/panel/", extWithCidr.externalRelayUrl);
        assertEquals("", extWithCidr.lanUrl);
        assertEquals(Collections.singletonList("198.51.100.0/24"), extWithCidr.allowCidrs);

        // Bare corporate IP without port honors explicit portField when allowCidrs covers it.
        ConnectionConfig bareWithCustomPort = ConnectionConfig.fromFormInputs(
            ConnectionConfig.Mode.BUILTIN,
            "198.51.100.10",
            "",
            "8443",
            "198.51.100.0/24",
            "",
            ""
        );
        assertEquals("https://198.51.100.10:8443/", bareWithCustomPort.lanUrl);
        assertEquals(8443, bareWithCustomPort.panelPort);
        assertEquals(Collections.singletonList("198.51.100.0/24"), bareWithCustomPort.allowCidrs);
    }
}
