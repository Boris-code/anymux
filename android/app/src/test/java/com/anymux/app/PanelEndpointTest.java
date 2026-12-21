package com.anymux.app;

import org.junit.Test;
import static org.junit.Assert.*;

public class PanelEndpointTest {
    @Test public void normalizesConnectionAndLoginAddresses() {
        assertEquals("https://panel.example/", PanelEndpoint.parse(" panel.example ").url());
        assertEquals("http://192.168.1.5:7681/", PanelEndpoint.parse("http://192.168.1.5:7681/index.html").url());
        assertEquals("https://panel.example/work/", PanelEndpoint.parse("https://panel.example/work/login.html").url());
        assertEquals("https://[::1]:7681/", PanelEndpoint.parse("https://[::1]:7681").url());
    }

    @Test public void rejectsNonServerAddressesAndCredentials() {
        String[] invalid = {"", "file:///tmp/panel", "javascript:alert(1)", "https://user:secret@example.com",
            "https://example.com?token=secret", "https://example.com/#/settings", "https://example.com:0",
            "https://example.com:99999", "https://exam ple.com", "https://example.com/\npath"};
        for (String input : invalid) {
            try { PanelEndpoint.parse(input); fail("Accepted invalid address: " + input); }
            catch (IllegalArgumentException expected) { /* must not persist credentials or tokens */ }
        }
    }

    @Test public void confinesNativeFeaturesToTheConfiguredOriginAndBasePath() {
        PanelEndpoint panel = PanelEndpoint.parse("https://panel.example/work/");
        assertTrue(panel.contains("https://panel.example:443/work/index.html#/settings"));
        assertTrue(panel.contains("HTTPS://PANEL.EXAMPLE/work/login.html"));
        assertFalse(panel.contains("https://panel.example.evil.test/work/"));
        assertFalse(panel.contains("https://evil@panel.example/work/"));
        assertFalse(panel.contains("http://panel.example/work/"));
        assertFalse(panel.contains("https://panel.example:7681/work/"));
        assertFalse(panel.contains("https://panel.example/workshop/"));
        assertFalse(panel.contains("https://panel.example/work/../other/"));
        assertTrue(PanelEndpoint.parse("https://panel.example").contains("https://panel.example"));
        assertFalse(panel.contains("blob:https://panel.example/123"));
        assertFalse(panel.contains(null));
    }

    @Test public void resolvesBootstrapHandoffsWithoutPersistingTheirTokens() {
        PanelEndpoint entry = PanelEndpoint.parse("https://example.github.io/panel/");
        assertEquals("https://192.168.1.10:7681/", entry.bootstrapTarget(entry.url(),
            "https://192.168.1.10:7681/login.html?relay=1", false).url());
        assertEquals("https://192.168.1.11:7681/", entry.bootstrapTarget(entry.url(),
            "https://192.168.1.11:7681/#handoff=not-a-real-token", false).url());
        assertEquals("https://100.64.10.2:7681/", entry.bootstrapTarget(entry.url(),
            "https://100.64.10.2:7681/#handoff=tailscale-token", false).url());
        assertNull(entry.bootstrapTarget(entry.url(), "http://192.168.1.10:7681/", false));
        assertNull(entry.bootstrapTarget(entry.url(), "https://elsewhere.example/", true));
        assertNull(entry.bootstrapTarget(entry.url(), "https://elsewhere.example/", false));
        assertNull(entry.bootstrapTarget("https://untrusted.example/", "https://192.168.1.10/", false));
        assertNull(entry.bootstrapTarget(entry.url(), "https://user:password@192.168.1.10/", false));
        assertNull(entry.bootstrapTarget(entry.url(), "javascript:alert(1)", false));
    }

    @Test public void builtinRelayAllowsManualPrivatePanelJumpAndRejectsUnsafeTargets() {
        PanelEndpoint builtin = PanelEndpoint.BUILTIN_ENTRY;
        assertTrue(builtin.isBuiltinRelay());
        assertTrue(builtin.contains(PanelEndpoint.BUILTIN_RELAY_URL));
        // Built-in jump page -> manual click on #go to private LAN IP stays inside WebView.
        assertEquals("https://192.168.1.12:7681/", builtin.bootstrapTarget(
            PanelEndpoint.BUILTIN_RELAY_URL,
            "https://192.168.1.12:7681/#handoff=tok&relay=1",
            true
        ).url());
        assertEquals("https://10.0.0.5:7681/", builtin.bootstrapTarget(
            PanelEndpoint.BUILTIN_RELAY_URL,
            "https://10.0.0.5:7681/login.html?relay=1",
            true
        ).url());
        assertEquals("https://100.100.5.9:7681/", builtin.bootstrapTarget(
            PanelEndpoint.BUILTIN_RELAY_URL,
            "https://100.100.5.9:7681/",
            true
        ).url());
        // External domain click STILL blocked (security invariant).
        assertNull(builtin.bootstrapTarget(PanelEndpoint.BUILTIN_RELAY_URL, "https://elsewhere.example/", true));
        assertNull(builtin.bootstrapTarget(PanelEndpoint.BUILTIN_RELAY_URL, "https://elsewhere.example/", false));
        // Octal leading-zero IP, public IP, loopback, link-local, multicast, zero-net ALL blocked.
        String[] blockedTargets = {
            "https://010.0.0.1:7681/",
            "https://192.168.001.10:7681/",
            "https://8.8.8.8:7681/",
            "https://127.0.0.1:7681/",
            "https://0.0.0.0:7681/",
            "https://169.254.1.10:7681/",
            "https://224.0.0.1:7681/",
            "https://100.63.0.1:7681/",
            "https://100.128.0.1:7681/",
            "https://172.15.0.1:7681/",
            "https://172.32.0.1:7681/",
        };
        for (String target : blockedTargets) {
            assertNull("Must reject unsafe target: " + target,
                builtin.bootstrapTarget(PanelEndpoint.BUILTIN_RELAY_URL, target, false));
            assertNull("Must reject unsafe gesture target: " + target,
                builtin.bootstrapTarget(PanelEndpoint.BUILTIN_RELAY_URL, target, true));
        }
        // Panel -> built-in appassets #store= writeback is contained by BUILTIN_ENTRY.
        assertTrue(PanelEndpoint.BUILTIN_ENTRY.contains(
            "https://appassets.androidplatform.net/relay/index.html?theme=misty-ink#store=secret&return=https%3A%2F%2F192.168.1.12%3A7681%2F"));
    }

    @Test public void sanitizesExternalAndSavedStateUrlsAgainstTokensAndLoginFlash() {
        assertTrue(PanelEndpoint.hasSensitiveFragment("https://192.168.1.10:7681/#handoff=abc"));
        assertTrue(PanelEndpoint.hasSensitiveFragment("https://appassets.androidplatform.net/relay/index.html#store=xyz&return=https://192.168.1.10:7681/"));
        assertTrue(PanelEndpoint.hasSensitiveFragment("https://192.168.1.10:7681/#theme=misty-ink&HANDOFF=abc"));
        assertFalse(PanelEndpoint.hasSensitiveFragment("https://192.168.1.10:7681/#/terminal/local"));

        assertNull(PanelEndpoint.sanitizeExternalUrl("https://192.168.1.10:7681/#handoff=secret"));
        assertNull(PanelEndpoint.sanitizeExternalUrl("https://example.github.io/relay/#store=secret&return=https://192.168.1.10:7681/"));
        assertNull(PanelEndpoint.sanitizeExternalUrl("javascript:alert(1)"));
        assertEquals("https://example.github.io/relay/",
            PanelEndpoint.sanitizeExternalUrl("https://example.github.io/relay/"));

        PanelEndpoint panel = PanelEndpoint.parse("https://192.168.1.10:7681/");
        assertEquals("https://192.168.1.10:7681/",
            PanelEndpoint.sanitizeSavedStateUrl(
                "https://192.168.1.10:7681/#handoff=secret-token&relay=1",
                panel,
                PanelEndpoint.BUILTIN_RELAY_URL
            ));
        assertEquals(PanelEndpoint.BUILTIN_RELAY_URL,
            PanelEndpoint.sanitizeSavedStateUrl(
                "https://192.168.1.10:7681/login.html?relay=1",
                panel,
                PanelEndpoint.BUILTIN_RELAY_URL
            ));
        assertEquals(PanelEndpoint.BUILTIN_RELAY_URL,
            PanelEndpoint.sanitizeSavedStateUrl(
                "https://untrusted.example/",
                panel,
                PanelEndpoint.BUILTIN_RELAY_URL
            ));
    }
}
