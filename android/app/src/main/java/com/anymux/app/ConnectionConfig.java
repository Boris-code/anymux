package com.anymux.app;

import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.List;
import java.util.Locale;

/**
 * Structured Android connection configuration persisted in SharedPreferences.
 * Supports built-in offline jump page mode (LAN IP + optional DuckDNS domain
 * + optional corporate/VPN allowCidrs) as well as backward-compatible external
 * relay URL mode, with one-time migration from the legacy single-field
 * "endpoint" preference.
 */
public final class ConnectionConfig {
    public enum Mode {
        BUILTIN("builtin"),
        EXTERNAL("external");

        public final String wire;
        Mode(String wire) { this.wire = wire; }

        public static Mode fromWire(String raw) {
            return "external".equalsIgnoreCase(raw) ? EXTERNAL : BUILTIN;
        }
    }

    /** Minimal key-value store abstraction so ConnectionConfig is unit-testable on the JVM. */
    public interface KeyValueStore {
        String getString(String key, String defValue);
        int getInt(String key, int defValue);
        boolean contains(String key);
        void putString(String key, String value);
        void putInt(String key, int value);
    }

    static final String KEY_MODE = "mode";
    static final String KEY_LAN_URL = "lanUrl";
    static final String KEY_DUCKDNS_DOMAIN = "duckdnsDomain";
    static final String KEY_PANEL_PORT = "panelPort";
    static final String KEY_CA_FINGERPRINT = "caFingerprint";
    static final String KEY_EXTERNAL_RELAY_URL = "externalRelayUrl";
    static final String KEY_ALLOW_CIDRS = "allowCidrs";
    static final String KEY_LEGACY_ENDPOINT = "endpoint";

    public final Mode mode;
    public final String lanUrl;
    public final String duckdnsDomain;
    public final int panelPort;
    public final String caFingerprint;
    public final String externalRelayUrl;
    public final List<String> allowCidrs;

    public ConnectionConfig(
            Mode mode,
            String lanUrl,
            String duckdnsDomain,
            int panelPort,
            String caFingerprint,
            String externalRelayUrl
    ) {
        this(mode, lanUrl, duckdnsDomain, panelPort, caFingerprint, externalRelayUrl, Collections.emptyList());
    }

    public ConnectionConfig(
            Mode mode,
            String lanUrl,
            String duckdnsDomain,
            int panelPort,
            String caFingerprint,
            String externalRelayUrl,
            Collection<String> allowCidrs
    ) {
        this.mode = mode == null ? Mode.BUILTIN : mode;
        this.lanUrl = lanUrl == null ? "" : lanUrl.trim();
        this.duckdnsDomain = duckdnsDomain == null ? "" : duckdnsDomain.trim().toLowerCase(Locale.ROOT);
        this.panelPort = (panelPort >= 1 && panelPort <= 65535) ? panelPort : PairingUri.DEFAULT_PORT;
        this.caFingerprint = caFingerprint == null ? "" : caFingerprint.trim().toUpperCase(Locale.ROOT);
        this.externalRelayUrl = externalRelayUrl == null ? "" : externalRelayUrl.trim();
        this.allowCidrs = PanelEndpoint.normalizeAllowCidrs(allowCidrs);
    }

    public static ConnectionConfig empty() {
        return new ConnectionConfig(Mode.BUILTIN, "", "", PairingUri.DEFAULT_PORT, "", "", Collections.emptyList());
    }

    public boolean isBuiltin() { return mode == Mode.BUILTIN; }

    public boolean isConfigured() {
        if (mode == Mode.BUILTIN) {
            return !lanUrl.isEmpty() || !duckdnsDomain.isEmpty();
        }
        return !externalRelayUrl.isEmpty();
    }

    public PanelEndpoint entryEndpoint() {
        if (mode == Mode.BUILTIN) return PanelEndpoint.BUILTIN_ENTRY;
        return PanelEndpoint.parse(externalRelayUrl);
    }

    public String entryUrl() {
        if (mode == Mode.BUILTIN) return PanelEndpoint.BUILTIN_RELAY_URL;
        return PanelEndpoint.parse(externalRelayUrl).url();
    }

    public String allowedDirectHost() {
        if (!lanUrl.isEmpty()) {
            PanelEndpoint ep = PanelEndpoint.parseAllowedLanUrl(lanUrl, allowCidrs);
            if (ep != null) return ep.host();
        }
        if (!externalRelayUrl.isEmpty()) {
            try { return PanelEndpoint.parse(externalRelayUrl).host(); } catch (IllegalArgumentException ignored) {}
        }
        return "";
    }

    /** URL suitable for "Open in Browser" (never hands out appassets.androidplatform.net). */
    public String browserFallbackUrl() {
        if (mode == Mode.EXTERNAL && !externalRelayUrl.isEmpty()) return externalRelayUrl;
        if (!externalRelayUrl.isEmpty()) return externalRelayUrl;
        if (!lanUrl.isEmpty()) return lanUrl;
        return "";
    }

    /** Returns a copy with an updated last-reachable LAN URL (ignoring invalid URLs). */
    public ConnectionConfig withLastLanUrl(String rawUrl) {
        PanelEndpoint valid = PanelEndpoint.parseAllowedLanUrl(rawUrl, allowCidrs);
        if (valid == null) return this;
        String normalized = "https://" + valid.host() + ":" + valid.effectivePort() + "/";
        return new ConnectionConfig(mode, normalized, duckdnsDomain, valid.effectivePort(), caFingerprint, externalRelayUrl, allowCidrs);
    }

    /**
     * Applies a parsed PairingUri onto this configuration:
     * - If parsed.allowCidrs is non-empty, stores them; otherwise preserves existing allowCidrs.
     * - If parsed provides a LAN URL or DuckDNS domain, switches cleanly to Mode.BUILTIN
     *   (upgrading legacy Mode.EXTERNAL users into the built-in offline jump page).
     */
    public ConnectionConfig applyPairingUri(PairingUri parsed) {
        if (parsed == null) return this;
        List<String> nextAllowCidrs = !parsed.allowCidrs.isEmpty() ? parsed.allowCidrs : this.allowCidrs;
        String nextFp = !parsed.caFingerprint.isEmpty() ? parsed.caFingerprint : this.caFingerprint;
        boolean hasBuiltinTarget = !parsed.lanUrl.isEmpty() || !parsed.duckdnsDomain.isEmpty();
        if (hasBuiltinTarget) {
            return new ConnectionConfig(
                    Mode.BUILTIN,
                    parsed.lanUrl,
                    parsed.duckdnsDomain,
                    parsed.panelPort,
                    nextFp,
                    parsed.externalRelayUrl,
                    nextAllowCidrs
            );
        }
        return new ConnectionConfig(
                Mode.EXTERNAL,
                "",
                "",
                parsed.panelPort,
                nextFp,
                parsed.externalRelayUrl,
                nextAllowCidrs
        );
    }

    /**
     * Merges a manual offline configuration submitted from the built-in jump page.
     * Throws IllegalArgumentException if all fields are invalid/empty.
     */
    public ConnectionConfig withManualBuiltinUpdate(String rawLanUrl, String rawDns, int rawPort, String rawFp) {
        return withManualBuiltinUpdate(rawLanUrl, rawDns, rawPort, rawFp, null);
    }

    /**
     * Merges a manual offline configuration (including optional allowCidrs) submitted from the
     * built-in jump page. Preserves existing allowCidrs when incomingAllowCidrs is empty/null.
     */
    public ConnectionConfig withManualBuiltinUpdate(
            String rawLanUrl,
            String rawDns,
            int rawPort,
            String rawFp,
            Collection<String> incomingAllowCidrs
    ) {
        List<String> nextAllowCidrs = mergeAllowCidrsForManualUpdate(this.allowCidrs, incomingAllowCidrs);
        int port = (rawPort >= 1 && rawPort <= 65535) ? rawPort : panelPort;
        String nextLan = "";
        if (rawLanUrl != null && !rawLanUrl.trim().isEmpty()) {
            PanelEndpoint ep = PanelEndpoint.parseAllowedLanUrl(rawLanUrl, nextAllowCidrs);
            if (ep == null) throw new IllegalArgumentException("局域网地址必须是有效的内网 https://IP:端口");
            port = ep.effectivePort();
            nextLan = "https://" + ep.host() + ":" + port + "/";
        }
        String nextDns = rawDns == null ? "" : PairingUri.normalizeDuckdnsDomain(rawDns);
        String nextFp = (rawFp == null || rawFp.trim().isEmpty())
                ? caFingerprint
                : PairingUri.normalizeFingerprint(rawFp);
        if (nextLan.isEmpty() && nextDns.isEmpty()) {
            throw new IllegalArgumentException("请填写局域网地址或动态域名");
        }
        return new ConnectionConfig(Mode.BUILTIN, nextLan, nextDns, port, nextFp, externalRelayUrl, nextAllowCidrs);
    }

    private static List<String> mergeAllowCidrsForManualUpdate(
            List<String> existing,
            Collection<String> incoming
    ) {
        if (incoming == null || incoming.isEmpty()) {
            return existing;
        }
        List<String> validatedIncoming = PanelEndpoint.parseAllowCidrsStrict(incoming);
        if (validatedIncoming.isEmpty()) {
            return existing;
        }
        List<String> merged = new ArrayList<>(existing.size() + validatedIncoming.size());
        merged.addAll(existing);
        merged.addAll(validatedIncoming);
        return PanelEndpoint.normalizeAllowCidrs(merged);
    }

    /**
     * Builds a ConnectionConfig from structured native settings inputs (legacy 5-arg overload).
     * Supports pasting an `anymux://connect?...` URI into the LAN field too.
     */
    public static ConnectionConfig fromFormInputs(
            String rawLanOrPairing,
            String rawDns,
            String rawPort,
            String rawExternalRelay,
            String existingFp
    ) {
        return fromFormInputs(null, rawLanOrPairing, rawDns, rawPort, "", rawExternalRelay, existingFp);
    }

    /**
     * Builds a ConnectionConfig from structured native settings inputs, including
     * explicit mode selection and optional comma-separated allowCidrs.
     */
    public static ConnectionConfig fromFormInputs(
            Mode preferredMode,
            String rawLanOrPairing,
            String rawDns,
            String rawPort,
            String rawAllowCidrs,
            String rawExternalRelay,
            String existingFp
    ) {
        String lanInput = rawLanOrPairing == null ? "" : rawLanOrPairing.trim();
        String dnsInput = rawDns == null ? "" : rawDns.trim();
        String portInput = rawPort == null ? "" : rawPort.trim();
        String allowInput = rawAllowCidrs == null ? "" : rawAllowCidrs.replace('，', ',').trim();
        String extInput = rawExternalRelay == null ? "" : rawExternalRelay.trim();

        List<String> formAllowCidrs = PanelEndpoint.parseAllowCidrsCsvStrict(allowInput);

        if (preferredMode == Mode.EXTERNAL) {
            if (extInput.toLowerCase(Locale.ROOT).startsWith("anymux://")) {
                PairingUri parsed = PairingUri.parse(extInput, formAllowCidrs);
                ConnectionConfig base = new ConnectionConfig(Mode.EXTERNAL, "", "", PairingUri.DEFAULT_PORT, existingFp, "", formAllowCidrs);
                return base.applyPairingUri(parsed);
            }
            if (extInput.isEmpty()) {
                throw new IllegalArgumentException("请填写外部跳转页地址");
            }
            PanelEndpoint ext = PanelEndpoint.parse(extInput);
            return new ConnectionConfig(Mode.EXTERNAL, "", "", ext.effectivePort(), existingFp, ext.url(), formAllowCidrs);
        }

        if (lanInput.toLowerCase(Locale.ROOT).startsWith("anymux://")) {
            PairingUri parsed = PairingUri.parse(lanInput, formAllowCidrs);
            ConnectionConfig base = new ConnectionConfig(Mode.BUILTIN, "", "", PairingUri.DEFAULT_PORT, existingFp, "", formAllowCidrs);
            return base.applyPairingUri(parsed);
        }

        if (preferredMode == null && !extInput.isEmpty() && lanInput.isEmpty() && dnsInput.isEmpty()) {
            PanelEndpoint ext = PanelEndpoint.parse(extInput);
            return new ConnectionConfig(Mode.EXTERNAL, "", "", ext.effectivePort(), existingFp, ext.url(), formAllowCidrs);
        }

        int port = PairingUri.parsePort(portInput, PairingUri.DEFAULT_PORT);
        String lanUrl = "";
        String dns = PairingUri.normalizeDuckdnsDomain(dnsInput);
        String externalRelay = "";

        if (preferredMode == null && !extInput.isEmpty()) {
            PanelEndpoint ext = PanelEndpoint.parse(extInput);
            if (!"https".equalsIgnoreCase(ext.uri.getScheme())) {
                throw new IllegalArgumentException("外部跳转页必须使用 https:// 地址");
            }
            externalRelay = ext.url();
        }

        if (!lanInput.isEmpty()) {
            String lanCandidate = (!portInput.isEmpty() && PanelEndpoint.parseStrictIpv4Octets(lanInput) != null)
                    ? (lanInput + ":" + port)
                    : lanInput;
            PairingUri parsedLan = PairingUri.parse(lanCandidate, formAllowCidrs);
            if (parsedLan.mode == Mode.BUILTIN) {
                lanUrl = parsedLan.lanUrl;
                if (dns.isEmpty()) dns = parsedLan.duckdnsDomain;
                if (portInput.isEmpty() || !lanUrl.isEmpty()) {
                    port = parsedLan.panelPort;
                }
            } else if (preferredMode == null && dns.isEmpty() && externalRelay.isEmpty()) {
                return parsedLan.toConnectionConfig(formAllowCidrs);
            } else {
                throw new IllegalArgumentException("局域网地址请填写内网 IP（如 https://192.168.1.10:7681）");
            }
        }

        if (lanUrl.isEmpty() && dns.isEmpty()) {
            throw new IllegalArgumentException("请填写局域网地址、DuckDNS 动态域名，或切换至外部跳转页");
        }
        return new ConnectionConfig(Mode.BUILTIN, lanUrl, dns, port, existingFp, externalRelay, formAllowCidrs);
    }

    /** Loads config from storage, performing clean one-time migration from legacy "endpoint". */
    public static ConnectionConfig load(KeyValueStore store) {
        if (store.contains(KEY_MODE)) {
            Mode mode = Mode.fromWire(store.getString(KEY_MODE, Mode.BUILTIN.wire));
            String lanUrl = store.getString(KEY_LAN_URL, "");
            String dns = store.getString(KEY_DUCKDNS_DOMAIN, "");
            int port = store.getInt(KEY_PANEL_PORT, PairingUri.DEFAULT_PORT);
            String fp = store.getString(KEY_CA_FINGERPRINT, "");
            String external = store.getString(KEY_EXTERNAL_RELAY_URL, "");
            List<String> allowCidrs = PanelEndpoint.parseAllowCidrsCsv(store.getString(KEY_ALLOW_CIDRS, ""));
            // Defensive validation of persisted values (validate lanUrl using persisted allowCidrs)
            PanelEndpoint validLan = PanelEndpoint.parseAllowedLanUrl(lanUrl, allowCidrs);
            String cleanLan = validLan != null ? ("https://" + validLan.host() + ":" + validLan.effectivePort() + "/") : "";
            String cleanDns = "";
            try { cleanDns = PairingUri.normalizeDuckdnsDomain(dns); } catch (IllegalArgumentException ignored) {}
            String cleanExt = "";
            if (!external.isEmpty()) {
                try { cleanExt = PanelEndpoint.parse(external).url(); } catch (IllegalArgumentException ignored) {}
            }
            return new ConnectionConfig(mode, cleanLan, cleanDns, port, fp, cleanExt, allowCidrs);
        }

        String legacy = store.getString(KEY_LEGACY_ENDPOINT, "");
        if (legacy != null && !legacy.trim().isEmpty()) {
            try {
                ConnectionConfig migrated = PairingUri.parseInput(legacy);
                migrated.save(store);
                return migrated;
            } catch (IllegalArgumentException ignored) {
                return empty();
            }
        }
        return empty();
    }

    public void save(KeyValueStore store) {
        store.putString(KEY_MODE, mode.wire);
        store.putString(KEY_LAN_URL, lanUrl);
        store.putString(KEY_DUCKDNS_DOMAIN, duckdnsDomain);
        store.putInt(KEY_PANEL_PORT, panelPort);
        store.putString(KEY_CA_FINGERPRINT, caFingerprint);
        store.putString(KEY_EXTERNAL_RELAY_URL, externalRelayUrl);
        store.putString(KEY_ALLOW_CIDRS, PanelEndpoint.formatAllowCidrsCsv(allowCidrs));
        // Keep legacy key mirrored with non-sensitive display value for rollback safety
        store.putString(KEY_LEGACY_ENDPOINT, isBuiltin() ? (!lanUrl.isEmpty() ? lanUrl : duckdnsDomain) : externalRelayUrl);
    }

    /**
     * Generates the DOCUMENT_START_SCRIPT injected into https://appassets.androidplatform.net
     * BEFORE page scripts execute. Seeds tmux_theme, syncs builtin config cache, and sets
     * window.PANEL_RELAY_CONFIG.
     */
    public String buildBuiltinRelayStartScript(String themeId, boolean hasBundledCa, String bundledCaFingerprint) {
        String safeTheme = (themeId == null || !themeId.matches("[a-z][a-z0-9-]{0,63}")) ? "misty-ink" : themeId;
        String effectiveFp = !caFingerprint.isEmpty() ? caFingerprint : (bundledCaFingerprint == null ? "" : bundledCaFingerprint.trim().toUpperCase(Locale.ROOT));
        String scopeHost = !duckdnsDomain.isEmpty() ? duckdnsDomain : "builtin";
        String lastIpKey = "panel_relay_last_ip:" + scopeHost + ":" + panelPort;
        String allowCidrsJson = jsStringArray(allowCidrs);

        StringBuilder js = new StringBuilder();
        js.append("if(window.top===window){");
        js.append("try{");
        js.append("localStorage.setItem('tmux_theme',").append(jsString(safeTheme)).append(");");
        js.append("localStorage.setItem('panel_relay_builtin_config',JSON.stringify({")
          .append("name:").append(jsString(duckdnsDomain))
          .append(",port:").append(panelPort)
          .append(",lastUrl:").append(jsString(lanUrl))
          .append(",allowCidrs:").append(allowCidrsJson)
          .append("}));");
        if (lanUrl.isEmpty()) {
            js.append("localStorage.removeItem(").append(jsString(lastIpKey)).append(");");
        }
        js.append("}catch(e){}");
        js.append("window.PANEL_RELAY_CONFIG={")
          .append("builtin:true")
          .append(",name:").append(jsString(duckdnsDomain))
          .append(",port:").append(panelPort)
          .append(",lastUrl:").append(jsString(lanUrl))
          .append(",allowCidrs:").append(allowCidrsJson)
          .append(",hasBundledCa:").append(hasBundledCa ? "true" : "false")
          .append(",caFingerprint:").append(jsString(effectiveFp))
          .append("};");
        js.append("}");
        return js.toString();
    }

    /**
     * Generates the DOCUMENT_START_SCRIPT injected into a trusted panel origin.
     * In BUILTIN mode, exposes window.__anymuxBuiltinRelay so login.html writes
     * #store= directly back to local APK assets with zero public internet dependency.
     */
    public String buildPanelStartScript(String themeId) {
        String safeTheme = (themeId == null || !themeId.matches("[a-z][a-z0-9-]{0,63}")) ? "misty-ink" : themeId;
        StringBuilder js = new StringBuilder();
        js.append("if(window.top===window){");
        js.append("try{localStorage.setItem('tmux_theme',").append(jsString(safeTheme)).append(");}catch(e){}");
        if (isBuiltin()) {
            js.append("window.__anymuxBuiltinRelay=").append(jsString(PanelEndpoint.BUILTIN_RELAY_URL)).append(";");
        }
        js.append("}");
        return js.toString();
    }

    static String jsStringArray(List<String> values) {
        StringBuilder sb = new StringBuilder("[");
        if (values != null) {
            for (int i = 0; i < values.size(); i++) {
                if (i > 0) sb.append(',');
                sb.append(jsString(values.get(i)));
            }
        }
        sb.append(']');
        return sb.toString();
    }

    /** JSON-safe double-quoted JS string literal without requiring org.json on JVM tests. */
    static String jsString(String raw) {
        String value = raw == null ? "" : raw;
        StringBuilder sb = new StringBuilder(value.length() + 2);
        sb.append('"');
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            switch (c) {
                case '"': sb.append("\\\""); break;
                case '\\': sb.append("\\\\"); break;
                case '\b': sb.append("\\b"); break;
                case '\f': sb.append("\\f"); break;
                case '\n': sb.append("\\n"); break;
                case '\r': sb.append("\\r"); break;
                case '\t': sb.append("\\t"); break;
                case '<': sb.append("\\u003c"); break;
                case '>': sb.append("\\u003e"); break;
                case '&': sb.append("\\u0026"); break;
                case '\u2028': sb.append("\\u2028"); break;
                case '\u2029': sb.append("\\u2029"); break;
                default:
                    if (c < 0x20) {
                        sb.append(String.format(Locale.ROOT, "\\u%04x", (int) c));
                    } else {
                        sb.append(c);
                    }
            }
        }
        sb.append('"');
        return sb.toString();
    }
}
