package com.anymux.app;

import java.net.URI;
import java.net.URISyntaxException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collection;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.regex.Pattern;

/** The only native origin is the panel the user explicitly connected to. */
public final class PanelEndpoint {
    public static final String BUILTIN_HOST = "appassets.androidplatform.net";
    public static final String BUILTIN_ORIGIN = "https://" + BUILTIN_HOST;
    public static final String BUILTIN_RELAY_URL = BUILTIN_ORIGIN + "/relay/index.html";
    public static final PanelEndpoint BUILTIN_ENTRY = parse(BUILTIN_ORIGIN + "/relay/");

    private static final Pattern STRICT_OCTET = Pattern.compile("^(?:0|[1-9]\\d{0,2})$");
    private static final Pattern STRICT_CIDR_PREFIX = Pattern.compile("^(?:[89]|[12]\\d|3[0-2])$");
    private static final Pattern SENSITIVE_FRAGMENT = Pattern.compile("(?i)(?:^|&)(?:handoff|store)=");
    private static final long[][] FORBIDDEN_IPV4_RANGES = {
        { 0x00000000L, 0x00FFFFFFL }, // 0.0.0.0/8
        { 0x7F000000L, 0x7FFFFFFFL }, // 127.0.0.0/8 loopback
        { 0xA9FE0000L, 0xA9FEFFFFL }, // 169.254.0.0/16 link-local
        { 0xE0000000L, 0xFFFFFFFFL }, // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved/broadcast
    };

    public final URI uri;

    private PanelEndpoint(URI uri) { this.uri = uri; }

    public static PanelEndpoint parse(String input) {
        String value = input == null ? "" : input.trim();
        if (value.isEmpty() || value.matches(".*[\\p{Cntrl}\\s].*")) throw new IllegalArgumentException("请输入有效的服务器地址");
        if (!value.contains("://")) value = "https://" + value;
        try {
            URI parsed = new URI(value).normalize();
            String scheme = parsed.getScheme() == null ? "" : parsed.getScheme().toLowerCase(Locale.ROOT);
            if (!(scheme.equals("https") || scheme.equals("http")) || parsed.getHost() == null
                    || parsed.getRawUserInfo() != null || parsed.getPort() == 0 || parsed.getPort() > 65535
                    || parsed.getRawQuery() != null || parsed.getRawFragment() != null) {
                throw new IllegalArgumentException("使用 http:// 或 https:// 地址，不包含账号、查询参数或页面片段");
            }
            String path = parsed.getRawPath();
            if (path == null || path.isEmpty()) path = "/";
            if (path.endsWith("/index.html") || path.endsWith("/login.html")) path = path.substring(0, path.lastIndexOf('/') + 1);
            if (!path.endsWith("/")) path += "/";
            return new PanelEndpoint(new URI(scheme + "://" + parsed.getRawAuthority().toLowerCase(Locale.ROOT) + path));
        } catch (URISyntaxException e) {
            throw new IllegalArgumentException("服务器地址格式不正确", e);
        }
    }

    public String origin() { return uri.getScheme() + "://" + uri.getRawAuthority(); }
    public String url() { return uri.toASCIIString(); }
    public String host() { return uri.getHost() == null ? "" : uri.getHost().toLowerCase(Locale.ROOT); }
    public int effectivePort() { return port(uri); }
    public boolean isBuiltinRelay() { return BUILTIN_ENTRY.contains(url()); }

    /**
     * Strict decimal IPv4 parser that rejects leading-zero octal forms such as
     * 010.0.0.1 as well as out-of-range octets.
     */
    public static int[] parseStrictIpv4Octets(String host) {
        if (host == null || host.isEmpty()) return null;
        String[] parts = host.split("\\.", -1);
        if (parts.length != 4) return null;
        int[] out = new int[4];
        for (int i = 0; i < 4; i++) {
            if (!STRICT_OCTET.matcher(parts[i]).matches()) return null;
            int value = Integer.parseInt(parts[i]);
            if (value < 0 || value > 255) return null;
            out[i] = value;
        }
        return out;
    }

    private static long ipv4ToLong(int[] o) {
        return ((o[0] & 0xFFL) << 24)
            | ((o[1] & 0xFFL) << 16)
            | ((o[2] & 0xFFL) << 8)
            | (o[3] & 0xFFL);
    }

    private static String longToIpv4(long value) {
        return ((value >>> 24) & 0xFFL) + "."
            + ((value >>> 16) & 0xFFL) + "."
            + ((value >>> 8) & 0xFFL) + "."
            + (value & 0xFFL);
    }

    private static long prefixMask(int prefix) {
        return (0xFFFFFFFFL << (32 - prefix)) & 0xFFFFFFFFL;
    }

    private static boolean overlapsForbiddenRange(long start, long end) {
        for (long[] range : FORBIDDEN_IPV4_RANGES) {
            if (start <= range[1] && range[0] <= end) return true;
        }
        return false;
    }

    /**
     * Validates a strict decimal IPv4 CIDR with prefix in [8, 32] and rejects any range
     * overlapping 0.0.0.0/8, 127.0.0.0/8, 169.254.0.0/16, or 224.0.0.0/4 (and 240.0.0.0/4).
     * Returns canonical "<network>/<prefix>", or null if invalid/forbidden.
     */
    public static String parseValidCidr(String raw) {
        if (raw == null) return null;
        String value = raw.trim();
        if (value.isEmpty()) return null;
        int slash = value.indexOf('/');
        if (slash <= 0 || slash == value.length() - 1 || value.indexOf('/', slash + 1) >= 0) {
            return null;
        }
        String ipPart = value.substring(0, slash);
        String prefixPart = value.substring(slash + 1);
        int[] octets = parseStrictIpv4Octets(ipPart);
        if (octets == null || !STRICT_CIDR_PREFIX.matcher(prefixPart).matches()) {
            return null;
        }
        int prefix = Integer.parseInt(prefixPart);
        long mask = prefixMask(prefix);
        long start = ipv4ToLong(octets) & mask;
        long end = start | (~mask & 0xFFFFFFFFL);
        if (overlapsForbiddenRange(start, end)) {
            return null;
        }
        return longToIpv4(start) + "/" + prefix;
    }

    /** Returns a deduplicated, immutable list of canonical valid CIDRs, dropping invalid entries. */
    public static List<String> normalizeAllowCidrs(Collection<String> raw) {
        if (raw == null || raw.isEmpty()) return Collections.emptyList();
        LinkedHashSet<String> seen = new LinkedHashSet<>();
        for (String item : raw) {
            String valid = parseValidCidr(item);
            if (valid != null) seen.add(valid);
        }
        if (seen.isEmpty()) return Collections.emptyList();
        return Collections.unmodifiableList(new ArrayList<>(seen));
    }

    /** Parses a comma-separated CIDR list into a deduplicated, immutable list of valid CIDRs. */
    public static List<String> parseAllowCidrsCsv(String csv) {
        if (csv == null || csv.trim().isEmpty()) return Collections.emptyList();
        return normalizeAllowCidrs(Arrays.asList(csv.split(",")));
    }

    /** Strictly validates every non-empty CIDR item, throwing IllegalArgumentException on any invalid/forbidden entry. */
    public static List<String> parseAllowCidrsStrict(Collection<String> raw) {
        if (raw == null || raw.isEmpty()) return Collections.emptyList();
        LinkedHashSet<String> seen = new LinkedHashSet<>();
        for (String item : raw) {
            if (item == null) continue;
            String trimmed = item.trim();
            if (trimmed.isEmpty()) continue;
            String valid = parseValidCidr(trimmed);
            if (valid == null) {
                throw new IllegalArgumentException("允许的内网网段格式无效或包含禁止网段：" + trimmed + "（需为 /8–/32 的合法 IPv4 CIDR）");
            }
            seen.add(valid);
        }
        if (seen.isEmpty()) return Collections.emptyList();
        return Collections.unmodifiableList(new ArrayList<>(seen));
    }

    /** Strictly validates a comma-separated CIDR list, rejecting any invalid or forbidden CIDR. */
    public static List<String> parseAllowCidrsCsvStrict(String csv) {
        if (csv == null || csv.trim().isEmpty()) return Collections.emptyList();
        return parseAllowCidrsStrict(Arrays.asList(csv.split(",")));
    }

    /** Formats a collection of valid CIDRs as a canonical comma-separated string. */
    public static String formatAllowCidrsCsv(Collection<String> cidrs) {
        List<String> normalized = normalizeAllowCidrs(cidrs);
        if (normalized.isEmpty()) return "";
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < normalized.size(); i++) {
            if (i > 0) sb.append(',');
            sb.append(normalized.get(i));
        }
        return sb.toString();
    }

    private static boolean matchesValidCidr(long ipLong, String rawCidr) {
        String valid = parseValidCidr(rawCidr);
        if (valid == null) return false;
        int slash = valid.indexOf('/');
        int[] netOctets = parseStrictIpv4Octets(valid.substring(0, slash));
        if (netOctets == null) return false;
        int prefix = Integer.parseInt(valid.substring(slash + 1));
        long mask = prefixMask(prefix);
        return (ipLong & mask) == (ipv4ToLong(netOctets) & mask);
    }

    /**
     * Returns true only for strict decimal private LAN / CGNAT (Tailscale) IPv4
     * addresses: RFC 1918 (10/8, 172.16/12, 192.168/16) and 100.64.0.0/10.
     * Explicitly rejects octal leading zeros, 0/8, 127/8, 169.254/16, 224+/4,
     * and all public IPv4 ranges.
     */
    public static boolean isAllowedPanelIp(String host) {
        return isAllowedPanelIp(host, Collections.emptyList());
    }

    /**
     * Returns true if host is a strict decimal IPv4 address (not in forbidden
     * 0/8, 127/8, 169.254/16, 224+/4) matching either default RFC 1918 +
     * Tailscale 100.64.0.0/10 OR any valid CIDR in allowCidrs.
     */
    public static boolean isAllowedPanelIp(String host, List<String> allowCidrs) {
        int[] o = parseStrictIpv4Octets(host);
        if (o == null) return false;
        if (o[0] == 0 || o[0] == 127) return false;
        if (o[0] == 169 && o[1] == 254) return false;
        if (o[0] >= 224) return false;
        if (o[0] == 10) return true;
        if (o[0] == 172 && o[1] >= 16 && o[1] <= 31) return true;
        if (o[0] == 192 && o[1] == 168) return true;
        if (o[0] == 100 && o[1] >= 64 && o[1] <= 127) return true;
        if (allowCidrs == null || allowCidrs.isEmpty()) return false;
        long ipLong = ipv4ToLong(o);
        for (String cidr : allowCidrs) {
            if (matchesValidCidr(ipLong, cidr)) return true;
        }
        return false;
    }

    /** Extracts the raw host part from a raw authority string (without userinfo/port). */
    static String extractRawHost(String rawAuthority) {
        if (rawAuthority == null || rawAuthority.isEmpty()) return null;
        if (rawAuthority.indexOf('@') >= 0) return null;
        if (rawAuthority.startsWith("[")) {
            int close = rawAuthority.indexOf(']');
            return close > 0 ? rawAuthority.substring(0, close + 1) : null;
        }
        int colon = rawAuthority.indexOf(':');
        return colon >= 0 ? rawAuthority.substring(0, colon) : rawAuthority;
    }

    /** Validates and normalizes a direct HTTPS private LAN panel origin URL. */
    public static PanelEndpoint parseAllowedLanUrl(String rawUrl) {
        return parseAllowedLanUrl(rawUrl, Collections.emptyList());
    }

    /** Validates and normalizes a direct HTTPS panel origin URL against default private ranges + allowCidrs. */
    public static PanelEndpoint parseAllowedLanUrl(String rawUrl, List<String> allowCidrs) {
        if (rawUrl == null || rawUrl.trim().isEmpty()) return null;
        try {
            PanelEndpoint ep = parse(rawUrl);
            if (!"https".equalsIgnoreCase(ep.uri.getScheme())) return null;
            String rawHost = extractRawHost(ep.uri.getRawAuthority());
            if (!isAllowedPanelIp(rawHost, allowCidrs)) return null;
            return ep;
        } catch (IllegalArgumentException e) {
            return null;
        }
    }

    /** Only the configured entry page may resolve a validated private/allowlisted HTTPS panel origin. */
    public PanelEndpoint bootstrapTarget(String currentUrl, String nextUrl, boolean userGesture) {
        return bootstrapTarget(currentUrl, nextUrl, userGesture, (String) null, Collections.emptyList());
    }

    public PanelEndpoint bootstrapTarget(String currentUrl, String nextUrl, boolean userGesture, String allowedDirectHost) {
        return bootstrapTarget(currentUrl, nextUrl, userGesture, allowedDirectHost, Collections.emptyList());
    }

    public PanelEndpoint bootstrapTarget(String currentUrl, String nextUrl, boolean userGesture, List<String> allowCidrs) {
        return bootstrapTarget(currentUrl, nextUrl, userGesture, null, allowCidrs);
    }

    /**
     * Resolves a cross-origin hop from this entry page (built-in appassets or
     * configured external relay) to a validated private/allowlisted HTTPS panel.
     * Arbitrary external domains are always rejected (even on user gesture), while
     * validated private/CIDR-allowlisted LAN panel targets remain inside WebView
     * even when the user taps a manual "go" button so the bundled CA is kept and
     * tokens never escape.
     */
    public PanelEndpoint bootstrapTarget(
            String currentUrl,
            String nextUrl,
            boolean userGesture,
            String allowedDirectHost,
            List<String> allowCidrs
    ) {
        if (currentUrl == null || nextUrl == null || !contains(currentUrl) || sameOrigin(nextUrl)) return null;
        try {
            URI next = new URI(nextUrl).normalize();
            if (!"https".equalsIgnoreCase(next.getScheme()) || next.getRawUserInfo() != null) return null;
            if (next.getPort() == 0 || next.getPort() > 65535) return null;
            String rawHost = extractRawHost(next.getRawAuthority());
            if (rawHost == null || rawHost.isEmpty()) return null;
            String normalizedHost = rawHost.toLowerCase(Locale.ROOT);
            boolean ipAllowed = isAllowedPanelIp(rawHost, allowCidrs);
            boolean directAllowed = allowedDirectHost != null && !allowedDirectHost.isEmpty()
                    && normalizedHost.equals(allowedDirectHost.toLowerCase(Locale.ROOT));
            if (!ipAllowed && !directAllowed) return null;

            String rawPath = next.getRawPath();
            String path = (rawPath == null || rawPath.isEmpty()) ? "/" : rawPath;
            if (userGesture && !("/".equals(path) || "/index.html".equals(path) || "/login.html".equals(path))) {
                return null;
            }
            return parse(next.getScheme() + "://" + next.getRawAuthority() + path);
        } catch (IllegalArgumentException | URISyntaxException e) { return null; }
    }

    /** Returns true if a URL fragment carries a handoff or store session token. */
    public static boolean hasSensitiveFragment(String url) {
        if (url == null) return false;
        int hash = url.indexOf('#');
        if (hash < 0 || hash + 1 >= url.length()) return false;
        String fragment = url.substring(hash + 1);
        return SENSITIVE_FRAGMENT.matcher(fragment).find();
    }

    /** Removes the #fragment component from any URL string. */
    public static String stripFragment(String url) {
        if (url == null) return null;
        int hash = url.indexOf('#');
        return hash >= 0 ? url.substring(0, hash) : url;
    }

    /**
     * Validates a URL before passing it to an external ACTION_VIEW intent.
     * Blocks any URL containing sensitive handoff/store fragments or unsupported schemes.
     */
    public static String sanitizeExternalUrl(String url) {
        if (url == null) return null;
        String trimmed = url.trim();
        if (trimmed.isEmpty() || hasSensitiveFragment(trimmed)) return null;
        String lower = trimmed.toLowerCase(Locale.ROOT);
        if (!(lower.startsWith("https://") || lower.startsWith("http://") || lower.startsWith("mailto:"))) {
            return null;
        }
        return trimmed;
    }

    /**
     * Sanitizes the current WebView URL before saving into Android instance state:
     * strips all #fragments (preventing token leakage into system Bundles) and
     * replaces /login.html (preventing login-page flash on process restore) with
     * the fallback entry URL.
     */
    public static String sanitizeSavedStateUrl(String currentUrl, PanelEndpoint activeEndpoint, String fallbackUrl) {
        if (currentUrl == null || currentUrl.isEmpty() || activeEndpoint == null || !activeEndpoint.contains(currentUrl)) {
            return fallbackUrl;
        }
        String withoutFragment = stripFragment(currentUrl);
        try {
            String path = new URI(withoutFragment).normalize().getRawPath();
            if (path != null && path.endsWith("/login.html")) {
                return fallbackUrl;
            }
        } catch (URISyntaxException e) {
            return fallbackUrl;
        }
        return withoutFragment;
    }

    public boolean sameOrigin(String url) {
        try {
            URI other = new URI(url);
            return other.getRawUserInfo() == null && uri.getScheme().equalsIgnoreCase(other.getScheme())
                    && uri.getHost() != null && uri.getHost().equalsIgnoreCase(other.getHost())
                    && port(uri) == port(other);
        } catch (Exception e) { return false; }
    }

    public boolean contains(String url) {
        if (!sameOrigin(url)) return false;
        try {
            String path = new URI(url).normalize().getRawPath();
            return (path == null || path.isEmpty() ? "/" : path).startsWith(uri.getRawPath());
        }
        catch (Exception e) { return false; }
    }

    private static int port(URI uri) { return uri.getPort() < 0 ? ("https".equalsIgnoreCase(uri.getScheme()) ? 443 : 80) : uri.getPort(); }
}
