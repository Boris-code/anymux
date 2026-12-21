package com.anymux.app;

import java.io.UnsupportedEncodingException;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.URLDecoder;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Pattern;

/**
 * Pure-Java parser for Anymux pairing QR codes and manual connection inputs:
 *   1. anymux://connect?ip=<lanIp>&port=<port>&dns=<subOrFqdn>&fp=<sha256>&allow=<cidrs>&relay=<optionalHttpsUrl>
 *   2. Direct LAN https://<ip>:<port>/ URL (or bare <ip> / <ip>:<port>)
 *   3. Bare DuckDNS subdomain or FQDN (e.g. mybox.duckdns.org[:port])
 *   4. Legacy external https://... relay URL (or explicit http://... server URL)
 */
public final class PairingUri {
    public static final int DEFAULT_PORT = 7681;

    private static final Pattern DNS_LABEL = Pattern.compile("^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$");
    private static final Pattern DNS_FQDN = Pattern.compile("^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$");
    private static final Pattern FINGERPRINT = Pattern.compile("^[0-9A-Fa-f:]{8,95}$");
    private static final Pattern PORT_NUMBER = Pattern.compile("^\\d{1,5}$");
    private static final Pattern DOTTED_QUAD = Pattern.compile("^\\d+(?:\\.\\d+){3}$");

    public final ConnectionConfig.Mode mode;
    public final String lanUrl;
    public final String duckdnsDomain;
    public final int panelPort;
    public final String caFingerprint;
    public final String externalRelayUrl;
    public final List<String> allowCidrs;

    private PairingUri(
            ConnectionConfig.Mode mode,
            String lanUrl,
            String duckdnsDomain,
            int panelPort,
            String caFingerprint,
            String externalRelayUrl,
            List<String> allowCidrs
    ) {
        this.mode = mode == null ? ConnectionConfig.Mode.BUILTIN : mode;
        this.lanUrl = lanUrl == null ? "" : lanUrl;
        this.duckdnsDomain = duckdnsDomain == null ? "" : duckdnsDomain;
        this.panelPort = (panelPort >= 1 && panelPort <= 65535) ? panelPort : DEFAULT_PORT;
        this.caFingerprint = caFingerprint == null ? "" : caFingerprint;
        this.externalRelayUrl = externalRelayUrl == null ? "" : externalRelayUrl;
        this.allowCidrs = PanelEndpoint.normalizeAllowCidrs(allowCidrs);
    }

    public ConnectionConfig toConnectionConfig() {
        return toConnectionConfig(Collections.emptyList());
    }

    public ConnectionConfig toConnectionConfig(List<String> fallbackAllowCidrs) {
        List<String> effectiveCidrs = !allowCidrs.isEmpty()
                ? allowCidrs
                : PanelEndpoint.normalizeAllowCidrs(fallbackAllowCidrs);
        return new ConnectionConfig(mode, lanUrl, duckdnsDomain, panelPort, caFingerprint, externalRelayUrl, effectiveCidrs);
    }

    /**
     * Normalizes a DuckDNS subdomain or FQDN input (e.g. "mybox" -> "mybox.duckdns.org").
     * Returns "" for empty input, or throws IllegalArgumentException on invalid syntax.
     */
    public static String normalizeDuckdnsDomain(String raw) {
        String value = raw == null ? "" : raw.trim().toLowerCase(Locale.ROOT);
        if (value.isEmpty()) return "";
        if (value.matches(".*[\\p{Cntrl}\\s].*") || value.contains("://") || value.contains("/")
                || value.contains("@") || value.contains("?") || value.contains("#") || value.contains("__")) {
            throw new IllegalArgumentException("动态域名格式不正确，例如 mybox 或 mybox.duckdns.org");
        }
        if (!value.contains(".")) {
            if (!DNS_LABEL.matcher(value).matches()) {
                throw new IllegalArgumentException("DuckDNS 子域名格式不正确，仅支持小写字母、数字和连字符");
            }
            return value + ".duckdns.org";
        }
        if (value.length() > 253 || !DNS_FQDN.matcher(value).matches()) {
            throw new IllegalArgumentException("动态域名格式不正确");
        }
        return value;
    }

    /** Validates and parses a port string (1..65535), returning fallback when empty. */
    public static int parsePort(String raw, int fallback) {
        String value = raw == null ? "" : raw.trim();
        if (value.isEmpty()) return fallback;
        if (!PORT_NUMBER.matcher(value).matches()) {
            throw new IllegalArgumentException("端口号必须是 1–65535 之间的整数");
        }
        int parsed = Integer.parseInt(value);
        if (parsed < 1 || parsed > 65535) {
            throw new IllegalArgumentException("端口号必须在 1–65535 之间");
        }
        return parsed;
    }

    /** Validates and normalizes a CA SHA-256 fingerprint, returning "" when empty. */
    public static String normalizeFingerprint(String raw) {
        String value = raw == null ? "" : raw.trim();
        if (value.isEmpty()) return "";
        if (!FINGERPRINT.matcher(value).matches()) {
            throw new IllegalArgumentException("CA 证书指纹格式不正确");
        }
        return value.toUpperCase(Locale.ROOT);
    }

    /** Parses any pairing URI or manual connection input with no pre-existing allowCidrs. */
    public static PairingUri parse(String rawInput) {
        return parse(rawInput, Collections.emptyList());
    }

    /**
     * Parses an `anymux://connect?...` pairing URI, direct LAN URL/IP, DuckDNS domain,
     * or legacy external URL while honoring existingAllowCidrs for bare/direct LAN IPs.
     */
    public static PairingUri parse(String rawInput, List<String> existingAllowCidrs) {
        String value = rawInput == null ? "" : rawInput.trim();
        if (value.isEmpty() || value.matches(".*[\\p{Cntrl}\\s].*")) {
            throw new IllegalArgumentException("请输入有效的服务器地址、动态域名或配对链接");
        }
        String lower = value.toLowerCase(Locale.ROOT);
        if (lower.startsWith("anymux://")) {
            return parseAnymuxUri(value, existingAllowCidrs);
        }

        List<String> normalizedExisting = PanelEndpoint.normalizeAllowCidrs(existingAllowCidrs);

        boolean hadScheme = value.contains("://");
        if (hadScheme) {
            if (!(lower.startsWith("https://") || lower.startsWith("http://"))) {
                throw new IllegalArgumentException("仅支持 https://、http:// 或 anymux://connect 链接");
            }
            PanelEndpoint ep = PanelEndpoint.parse(value);
            if ("https".equalsIgnoreCase(ep.uri.getScheme())) {
                String rawHost = PanelEndpoint.extractRawHost(ep.uri.getRawAuthority());
                if (PanelEndpoint.isAllowedPanelIp(rawHost, normalizedExisting) && "/".equals(ep.uri.getRawPath())) {
                    int port = ep.effectivePort();
                    return new PairingUri(
                            ConnectionConfig.Mode.BUILTIN,
                            "https://" + rawHost + ":" + port + "/",
                            "",
                            port,
                            "",
                            "",
                            Collections.emptyList()
                    );
                }
                if (rawHost != null && DOTTED_QUAD.matcher(rawHost).matches() && "/".equals(ep.uri.getRawPath())) {
                    throw new IllegalArgumentException("局域网 IP 不在允许的内网范围内，请先添加对应网段（CIDR）");
                }
                if (rawHost != null && rawHost.toLowerCase(Locale.ROOT).endsWith(".duckdns.org")
                        && "/".equals(ep.uri.getRawPath())) {
                    int port = ep.uri.getPort() > 0 ? ep.uri.getPort() : DEFAULT_PORT;
                    return new PairingUri(
                            ConnectionConfig.Mode.BUILTIN,
                            "",
                            normalizeDuckdnsDomain(rawHost),
                            port,
                            "",
                            "",
                            Collections.emptyList()
                    );
                }
            }
            return new PairingUri(ConnectionConfig.Mode.EXTERNAL, "", "", ep.effectivePort(), "", ep.url(), Collections.emptyList());
        }

        // Bare convenience inputs without scheme: <ip>, <ip>:<port>, <mybox.duckdns.org>[:port], or <host>[:port][/path]
        if (!value.contains("/") && !value.contains("?") && !value.contains("#") && !value.contains("@")) {
            int colon = value.lastIndexOf(':');
            String hostPart = colon > 0 && value.indexOf(':') == colon ? value.substring(0, colon) : value;
            String portPart = colon > 0 && value.indexOf(':') == colon ? value.substring(colon + 1) : "";
            int port = parsePort(portPart, DEFAULT_PORT);
            if (DOTTED_QUAD.matcher(hostPart).matches()) {
                if (!PanelEndpoint.isAllowedPanelIp(hostPart, normalizedExisting)) {
                    throw new IllegalArgumentException("局域网 IP 不在允许的内网范围内，请先添加对应网段（CIDR）");
                }
                return new PairingUri(
                        ConnectionConfig.Mode.BUILTIN,
                        "https://" + hostPart + ":" + port + "/",
                        "",
                        port,
                        "",
                        "",
                        Collections.emptyList()
                );
            }
            String lowerHost = hostPart.toLowerCase(Locale.ROOT);
            if (lowerHost.endsWith(".duckdns.org")) {
                return new PairingUri(
                        ConnectionConfig.Mode.BUILTIN,
                        "",
                        normalizeDuckdnsDomain(lowerHost),
                        port,
                        "",
                        "",
                        Collections.emptyList()
                );
            }
        }

        PanelEndpoint fallback = PanelEndpoint.parse(value);
        return new PairingUri(ConnectionConfig.Mode.EXTERNAL, "", "", fallback.effectivePort(), "", fallback.url(), Collections.emptyList());
    }

    private static PairingUri parseAnymuxUri(String value, List<String> existingAllowCidrs) {
        if (value.isEmpty() || value.matches(".*[\\p{Cntrl}\\s].*")) {
            throw new IllegalArgumentException("配对链接格式不正确");
        }
        URI uri;
        try {
            uri = new URI(value);
        } catch (URISyntaxException e) {
            throw new IllegalArgumentException("配对链接格式不正确", e);
        }
        if (!"anymux".equalsIgnoreCase(uri.getScheme())
                || !"connect".equalsIgnoreCase(uri.getHost())
                || uri.getRawUserInfo() != null
                || uri.getRawFragment() != null) {
            throw new IllegalArgumentException("配对链接必须为 anymux://connect?... 且不包含凭据或片段");
        }

        Map<String, String> params = parseQuery(uri.getRawQuery());
        String rawIp = params.getOrDefault("ip", "").trim();
        String rawPort = params.getOrDefault("port", "").trim();
        String rawDns = params.getOrDefault("dns", "").trim();
        String rawFp = params.getOrDefault("fp", "").trim();
        String rawRelay = params.getOrDefault("relay", "").trim();
        String rawAllow = params.getOrDefault("allow", "").trim();

        List<String> parsedAllowCidrs = PanelEndpoint.parseAllowCidrsCsvStrict(rawAllow);
        List<String> effectiveAllowCidrs = !parsedAllowCidrs.isEmpty()
                ? parsedAllowCidrs
                : PanelEndpoint.normalizeAllowCidrs(existingAllowCidrs);

        int port = parsePort(rawPort, DEFAULT_PORT);
        String lanUrl = "";
        if (!rawIp.isEmpty()) {
            if (!PanelEndpoint.isAllowedPanelIp(rawIp, effectiveAllowCidrs)) {
                throw new IllegalArgumentException("配对链接中的局域网 IP 不在允许的内网范围内");
            }
            lanUrl = "https://" + rawIp + ":" + port + "/";
        }
        String dns = normalizeDuckdnsDomain(rawDns);
        String fp = normalizeFingerprint(rawFp);

        String externalRelayUrl = "";
        if (!rawRelay.isEmpty()) {
            PanelEndpoint relayEp = PanelEndpoint.parse(rawRelay);
            if (!"https".equalsIgnoreCase(relayEp.uri.getScheme())) {
                throw new IllegalArgumentException("外部跳转页必须使用 https:// 地址");
            }
            externalRelayUrl = relayEp.url();
        }

        if (lanUrl.isEmpty() && dns.isEmpty() && externalRelayUrl.isEmpty()) {
            throw new IllegalArgumentException("配对链接缺少局域网地址、动态域名或跳转页地址");
        }

        if (!lanUrl.isEmpty() || !dns.isEmpty()) {
            return new PairingUri(ConnectionConfig.Mode.BUILTIN, lanUrl, dns, port, fp, externalRelayUrl, parsedAllowCidrs);
        }
        return new PairingUri(ConnectionConfig.Mode.EXTERNAL, "", "", port, fp, externalRelayUrl, parsedAllowCidrs);
    }

    /** Parses an `anymux://connect?...` pairing URI into a ConnectionConfig. */
    public static ConnectionConfig parsePairingUri(String rawInput) {
        return parsePairingUri(rawInput, Collections.emptyList());
    }

    /** Parses an `anymux://connect?...` pairing URI into a ConnectionConfig with optional existing allowCidrs. */
    public static ConnectionConfig parsePairingUri(String rawInput, List<String> existingAllowCidrs) {
        String value = rawInput == null ? "" : rawInput.trim();
        return parseAnymuxUri(value, existingAllowCidrs).toConnectionConfig(existingAllowCidrs);
    }

    /**
     * Parses any user-provided QR or text input into a ConnectionConfig:
     * `anymux://connect?...`, direct LAN IP / URL, DuckDNS FQDN, or legacy external URL.
     */
    public static ConnectionConfig parseInput(String rawInput) {
        return parseInput(rawInput, Collections.emptyList());
    }

    /** Parses any user-provided QR or text input into a ConnectionConfig honoring existingAllowCidrs. */
    public static ConnectionConfig parseInput(String rawInput, List<String> existingAllowCidrs) {
        return parse(rawInput, existingAllowCidrs).toConnectionConfig(existingAllowCidrs);
    }

    private static Map<String, String> parseQuery(String rawQuery) {
        Map<String, String> out = new HashMap<>();
        if (rawQuery == null || rawQuery.isEmpty()) return out;
        String[] pairs = rawQuery.split("&");
        for (String pair : pairs) {
            if (pair.isEmpty()) continue;
            int eq = pair.indexOf('=');
            String rawKey = eq >= 0 ? pair.substring(0, eq) : pair;
            String rawVal = eq >= 0 ? pair.substring(eq + 1) : "";
            String key = decodeUtf8(rawKey).trim().toLowerCase(Locale.ROOT);
            String val = decodeUtf8(rawVal);
            if (!key.isEmpty()) {
                if ("allow".equals(key) && out.containsKey(key)) {
                    out.put(key, out.get(key) + "," + val);
                } else {
                    out.put(key, val);
                }
            }
        }
        return out;
    }

    private static String decodeUtf8(String value) {
        try {
            return URLDecoder.decode(value, "UTF-8");
        } catch (UnsupportedEncodingException e) {
            throw new IllegalStateException("UTF-8 unsupported", e);
        }
    }
}
