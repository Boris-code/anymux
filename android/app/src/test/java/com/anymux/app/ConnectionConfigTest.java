package com.anymux.app;

import org.junit.Test;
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
}
