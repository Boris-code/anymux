package com.anymux.app;

import java.net.URI;
import java.net.URISyntaxException;
import java.util.Locale;
import java.util.regex.Pattern;

/** The only native origin is the panel the user explicitly connected to. */
public final class PanelEndpoint {
    public static final String BUILTIN_HOST = "appassets.androidplatform.net";
    public static final String BUILTIN_ORIGIN = "https://" + BUILTIN_HOST;
    public static final String BUILTIN_RELAY_URL = BUILTIN_ORIGIN + "/relay/index.html";
    public static final PanelEndpoint BUILTIN_ENTRY = parse(BUILTIN_ORIGIN + "/relay/");

    private static final Pattern STRICT_OCTET = Pattern.compile("^(?:0|[1-9]\\d{0,2})$");
    private static final Pattern SENSITIVE_FRAGMENT = Pattern.compile("(?i)(?:^|&)(?:handoff|store)=");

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

    /**
     * Returns true only for strict decimal private LAN / CGNAT (Tailscale) IPv4
     * addresses: RFC 1918 (10/8, 172.16/12, 192.168/16) and 100.64.0.0/10.
     * Explicitly rejects octal leading zeros, 0/8, 127/8, 169.254/16, 224+/4,
     * and all public IPv4 ranges.
     */
    public static boolean isAllowedPanelIp(String host) {
        int[] o = parseStrictIpv4Octets(host);
        if (o == null) return false;
        if (o[0] == 0 || o[0] == 127) return false;
        if (o[0] == 169 && o[1] == 254) return false;
        if (o[0] >= 224) return false;
        if (o[0] == 10) return true;
        if (o[0] == 172 && o[1] >= 16 && o[1] <= 31) return true;
        if (o[0] == 192 && o[1] == 168) return true;
        return o[0] == 100 && o[1] >= 64 && o[1] <= 127;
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
        if (rawUrl == null || rawUrl.trim().isEmpty()) return null;
        try {
            PanelEndpoint ep = parse(rawUrl);
            if (!"https".equalsIgnoreCase(ep.uri.getScheme())) return null;
            String rawHost = extractRawHost(ep.uri.getRawAuthority());
            if (!isAllowedPanelIp(rawHost)) return null;
            return ep;
        } catch (IllegalArgumentException e) {
            return null;
        }
    }

    /** Only the configured entry page may resolve a validated private/allowlisted HTTPS panel origin. */
    public PanelEndpoint bootstrapTarget(String currentUrl, String nextUrl, boolean userGesture) {
        return bootstrapTarget(currentUrl, nextUrl, userGesture, null);
    }

    /**
     * Resolves a cross-origin hop from this entry page (built-in appassets or
     * configured external relay) to a validated private/allowlisted HTTPS panel.
     * Arbitrary external domains are always rejected (even on user gesture), while
     * validated private LAN panel targets remain inside WebView even when the user
     * taps a manual "go" button so the bundled CA is kept and tokens never escape.
     */
    public PanelEndpoint bootstrapTarget(String currentUrl, String nextUrl, boolean userGesture, String allowedDirectHost) {
        if (currentUrl == null || nextUrl == null || !contains(currentUrl) || sameOrigin(nextUrl)) return null;
        try {
            URI next = new URI(nextUrl).normalize();
            if (!"https".equalsIgnoreCase(next.getScheme()) || next.getRawUserInfo() != null) return null;
            if (next.getPort() == 0 || next.getPort() > 65535) return null;
            String rawHost = extractRawHost(next.getRawAuthority());
            if (rawHost == null || rawHost.isEmpty()) return null;
            String normalizedHost = rawHost.toLowerCase(Locale.ROOT);
            boolean ipAllowed = isAllowedPanelIp(rawHost);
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
