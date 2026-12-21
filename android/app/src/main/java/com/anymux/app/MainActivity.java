package com.anymux.app;

import android.app.Activity;
import android.app.AlertDialog;
import android.annotation.SuppressLint;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.os.Message;
import android.text.InputType;
import android.util.Base64;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.SslErrorHandler;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import androidx.core.content.FileProvider;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import androidx.webkit.ScriptHandler;
import androidx.webkit.WebViewAssetLoader;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import com.google.zxing.integration.android.IntentIntegrator;
import com.google.zxing.integration.android.IntentResult;

import org.json.JSONArray;
import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class MainActivity extends Activity {
    private static final int PICK_FILE = 41, SAVE_FILE = 42;
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private final ArrayDeque<WebView> children = new ArrayDeque<>();
    private SharedPreferences preferences;
    private ConnectionConfig.KeyValueStore configStore;
    private ConnectionConfig config;
    private WebViewAssetLoader assetLoader;
    private FrameLayout root, browser, childContainer;
    private WebView main;
    private PanelEndpoint endpoint, entry;
    private EditText lanField, dnsField, portField, allowCidrsField, externalField;
    private View builtinSection, externalSection;
    private Button builtinModeBtn, externalModeBtn;
    private ConnectionConfig.Mode selectedMode = ConnectionConfig.Mode.BUILTIN;
    private String pendingCaFingerprint = "";
    private ValueCallback<Uri[]> fileChooser;
    private ProgressBar progress;
    private View connection, errorView, customView;
    private WebChromeClient.CustomViewCallback customViewCallback;
    private byte[] pendingBytes;
    private String pendingUrl, nativeScript, panelThemeBg, panelThemeFg;
    private String bundledCaFingerprint = "";
    private boolean imeVisible, sslErrorShown, hasBundledCa, scannerFromRelay;
    private ScriptHandler themeScript;

    @Override public void onCreate(Bundle savedState) {
        super.onCreate(savedState);
        preferences = getSharedPreferences("connection", MODE_PRIVATE);
        configStore = new ConnectionConfig.KeyValueStore() {
            @Override public String getString(String key, String defValue) { return preferences.getString(key, defValue); }
            @Override public int getInt(String key, int defValue) { return preferences.getInt(key, defValue); }
            @Override public boolean contains(String key) { return preferences.contains(key); }
            @Override public void putString(String key, String value) { preferences.edit().putString(key, value).apply(); }
            @Override public void putInt(String key, int value) { preferences.edit().putInt(key, value).apply(); }
        };
        detectBundledCa();
        assetLoader = buildRelayAssetLoader();

        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        root = new FrameLayout(this);
        root.setBackgroundColor(color(R.color.surface));
        setContentView(root);
        WindowCompat.getInsetsController(getWindow(), root).setAppearanceLightNavigationBars(true);
        if (Build.VERSION.SDK_INT < 27) getWindow().setNavigationBarColor(Color.BLACK);
        ViewCompat.setOnApplyWindowInsetsListener(root, (view, insets) -> {
            Insets bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
            Insets ime = insets.getInsets(WindowInsetsCompat.Type.ime());
            imeVisible = insets.isVisible(WindowInsetsCompat.Type.ime());
            view.setPadding(bars.left, bars.top, bars.right, Math.max(bars.bottom, ime.bottom));
            // This container handles every inset. WebView receives its actual usable
            // bounds once, avoiding IME padding plus a second visual-viewport resize.
            return WindowInsetsCompat.CONSUMED;
        });
        if (Build.VERSION.SDK_INT >= 33) getOnBackInvokedDispatcher().registerOnBackInvokedCallback(0, this::back);
        try (InputStream input = getAssets().open("native-client.js")) {
            ByteArrayOutputStream script = new ByteArrayOutputStream();
            byte[] buffer = new byte[8192]; int count;
            while ((count = input.read(buffer)) != -1) script.write(buffer, 0, count);
            nativeScript = new String(script.toByteArray(), StandardCharsets.UTF_8);
        } catch (Exception e) { nativeScript = ""; }

        config = ConnectionConfig.load(configStore);
        if (!config.isConfigured()) {
            showConnection();
        } else {
            try {
                entry = endpoint = config.entryEndpoint();
                String initialUrl = config.isBuiltin()
                    ? config.entryUrl()
                    : (savedState == null
                        ? config.entryUrl()
                        : PanelEndpoint.sanitizeSavedStateUrl(savedState.getString("lastUrl"), endpoint, config.entryUrl()));
                openPanel(initialUrl);
            } catch (IllegalArgumentException e) {
                showConnection();
            }
        }
    }

    private WebViewAssetLoader buildRelayAssetLoader() {
        WebViewAssetLoader.AssetsPathHandler assetsHandler = new WebViewAssetLoader.AssetsPathHandler(this);
        return new WebViewAssetLoader.Builder()
            .setDomain(PanelEndpoint.BUILTIN_HOST)
            .addPathHandler("/relay/", path -> {
                String normalized = (path == null || path.isEmpty() || "/".equals(path)) ? "index.html" : path;
                while (normalized.startsWith("/")) normalized = normalized.substring(1);
                if (normalized.isEmpty()) normalized = "index.html";
                if (normalized.contains("..") || normalized.contains("\\")) return null;
                WebResourceResponse response = assetsHandler.handle("relay/" + normalized);
                if (response != null && response.getEncoding() == null) {
                    String mime = response.getMimeType();
                    if (mime != null && (mime.startsWith("text/") || mime.contains("javascript") || mime.contains("json"))) {
                        response.setEncoding("utf-8");
                    }
                }
                return response;
            })
            .build();
    }

    @SuppressLint("DiscouragedApi")
    private void detectBundledCa() {
        int resId = getResources().getIdentifier("panel_ca", "raw", getPackageName());
        hasBundledCa = BuildConfig.HAS_BUNDLED_CA || resId != 0;
        if (resId == 0) return;
        try (InputStream in = getResources().openRawResource(resId)) {
            X509Certificate cert = (X509Certificate) CertificateFactory.getInstance("X.509").generateCertificate(in);
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(cert.getEncoded());
            StringBuilder fp = new StringBuilder(digest.length * 3);
            for (int i = 0; i < digest.length; i++) {
                if (i > 0) fp.append(':');
                fp.append(String.format(Locale.ROOT, "%02X", digest[i] & 0xff));
            }
            bundledCaFingerprint = fp.toString();
        } catch (Exception ignored) {
            bundledCaFingerprint = "";
        }
    }

    private void showConnection() {
        hideIme();
        updateTheme("#F7F4EE", "#1F2429");
        if (connection != null) root.removeView(connection);
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setBackgroundColor(color(R.color.surface));
        LinearLayout body = new LinearLayout(this);
        body.setOrientation(LinearLayout.VERTICAL);
        body.setGravity(Gravity.CENTER_VERTICAL);
        body.setPadding(dp(24), dp(28), dp(24), dp(28));
        scroll.addView(body, new ScrollView.LayoutParams(-1, -1));

        LinearLayout header = new LinearLayout(this);
        header.setOrientation(LinearLayout.HORIZONTAL);
        header.setGravity(Gravity.CENTER_VERTICAL);
        ImageView icon = new ImageView(this);
        icon.setImageResource(R.drawable.app_icon);
        icon.setContentDescription("Anymux");
        LinearLayout.LayoutParams iconSize = new LinearLayout.LayoutParams(dp(44), dp(44));
        iconSize.rightMargin = dp(14);
        header.addView(icon, iconSize);
        LinearLayout titleWrap = new LinearLayout(this);
        titleWrap.setOrientation(LinearLayout.VERTICAL);
        titleWrap.addView(text("Anymux", 13, R.color.accent, true));
        titleWrap.addView(text("连接工作台", 24, R.color.ink, true));
        header.addView(titleWrap);
        body.addView(header);

        // Compact status card: offline readiness + CA bundle + saved LAN IP + allowCidrs
        LinearLayout statusCard = new LinearLayout(this);
        statusCard.setOrientation(LinearLayout.VERTICAL);
        statusCard.setPadding(dp(14), dp(12), dp(14), dp(12));
        statusCard.setBackground(shape(R.color.panel, 14));
        String modeSummary = (config != null && !config.isBuiltin())
            ? "当前模式：外部跳转页（建议切换为内置离线引导页）"
            : "内置离线引导页：就绪";
        statusCard.addView(text(modeSummary, 13, R.color.ink, true));
        String caSummary = hasBundledCa
            ? ("本地 CA 证书：已内置" + (bundledCaFingerprint.length() >= 11 ? " (" + bundledCaFingerprint.substring(0, 11) + "…)" : ""))
            : "本地 CA 证书：未内置（请在系统安全设置安装 CA）";
        TextView caLine = text(caSummary, 12, R.color.muted, false);
        spaceAbove(caLine, 4); statusCard.addView(caLine);
        if (config != null && !config.lanUrl.isEmpty()) {
            TextView lanLine = text("已保存局域网地址：" + config.lanUrl, 12, R.color.muted, false);
            spaceAbove(lanLine, 4); statusCard.addView(lanLine);
        }
        if (config != null && !config.allowCidrs.isEmpty()) {
            TextView cidrLine = text("允许的内网网段：" + PanelEndpoint.formatAllowCidrsCsv(config.allowCidrs), 12, R.color.muted, false);
            spaceAbove(cidrLine, 4); statusCard.addView(cidrLine);
        }
        spaceAbove(statusCard, 18); body.addView(statusCard);

        // Step 1: QR pairing (fastest path)
        TextView step1 = text("1. 扫码配对（推荐）", 13, R.color.ink, true);
        spaceAbove(step1, 20); body.addView(step1);
        Button scan = button("扫描电脑二维码", () -> launchScanner(false));
        scan.setTextColor(color(R.color.surface));
        scan.setBackgroundTintList(android.content.res.ColorStateList.valueOf(color(R.color.accent)));
        spaceAbove(scan, 8); body.addView(scan);

        // Step 2: Mode selector + network config
        TextView step2 = text("2. 连接模式与网络配置", 13, R.color.ink, true);
        spaceAbove(step2, 22); body.addView(step2);

        LinearLayout modeRow = new LinearLayout(this);
        modeRow.setOrientation(LinearLayout.HORIZONTAL);
        builtinModeBtn = button("内置离线跳转页（推荐）", () -> selectConnectionMode(ConnectionConfig.Mode.BUILTIN));
        externalModeBtn = button("外部跳转页", () -> selectConnectionMode(ConnectionConfig.Mode.EXTERNAL));
        LinearLayout.LayoutParams leftMode = new LinearLayout.LayoutParams(0, -2, 1.35f);
        leftMode.rightMargin = dp(8);
        LinearLayout.LayoutParams rightMode = new LinearLayout.LayoutParams(0, -2, 1f);
        modeRow.addView(builtinModeBtn, leftMode);
        modeRow.addView(externalModeBtn, rightMode);
        spaceAbove(modeRow, 8); body.addView(modeRow);

        // Built-in offline jump page inputs
        LinearLayout builtinBox = new LinearLayout(this);
        builtinBox.setOrientation(LinearLayout.VERTICAL);
        TextView lanLabel = text("局域网地址（支持无外网直连）", 12, R.color.muted, false);
        spaceAbove(lanLabel, 12); builtinBox.addView(lanLabel);
        lanField = field("https://192.168.x.x:7681 或粘贴配对链接",
            InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI, "局域网地址");
        spaceAbove(lanField, 6); builtinBox.addView(lanField);

        TextView dnsLabel = text("动态域名（可选 · DuckDNS）", 12, R.color.muted, false);
        spaceAbove(dnsLabel, 12); builtinBox.addView(dnsLabel);
        dnsField = field("mybox 或 mybox.duckdns.org",
            InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI, "动态域名");
        spaceAbove(dnsField, 6); builtinBox.addView(dnsField);

        TextView portLabel = text("面板端口", 12, R.color.muted, false);
        spaceAbove(portLabel, 12); builtinBox.addView(portLabel);
        portField = field("7681", InputType.TYPE_CLASS_NUMBER, "面板端口");
        spaceAbove(portField, 6); builtinBox.addView(portField);
        builtinSection = builtinBox;
        body.addView(builtinSection);

        // Legacy external relay URL inputs
        LinearLayout externalBox = new LinearLayout(this);
        externalBox.setOrientation(LinearLayout.VERTICAL);
        TextView extLabel = text("外部跳转页地址（兼容旧版 GitHub Pages）", 12, R.color.muted, false);
        spaceAbove(extLabel, 12); externalBox.addView(extLabel);
        externalField = field("https://example.github.io/relay/",
            InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI, "外部跳转页地址");
        spaceAbove(externalField, 6); externalBox.addView(externalField);
        externalSection = externalBox;
        body.addView(externalSection);

        // Corporate/VPN custom LAN CIDRs (applies to both built-in and external modes)
        TextView cidrLabel = text("允许的内网网段（CIDR，可选）", 12, R.color.muted, false);
        spaceAbove(cidrLabel, 12); body.addView(cidrLabel);
        allowCidrsField = field("如 198.51.100.0/24，逗号分隔",
            InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI, "允许的内网网段");
        spaceAbove(allowCidrsField, 6); body.addView(allowCidrsField);

        ConnectionConfig initial = config != null && config.isConfigured() ? config : defaultInitialConfig();
        fillConnectionForm(initial);

        Button connect = button("连接工作台", () -> {
            clearFormErrors();
            try {
                String existingFp = !pendingCaFingerprint.isEmpty()
                    ? pendingCaFingerprint
                    : (config != null ? config.caFingerprint : "");
                ConnectionConfig next = ConnectionConfig.fromFormInputs(
                    selectedMode,
                    lanField.getText().toString(),
                    dnsField.getText().toString(),
                    portField.getText().toString(),
                    allowCidrsField.getText().toString(),
                    externalField.getText().toString(),
                    existingFp
                );
                config = next;
                pendingCaFingerprint = "";
                config.save(configStore);
                root.removeView(connection); connection = null;
                openFromConfig();
            } catch (IllegalArgumentException e) {
                String msg = e.getMessage() != null ? e.getMessage() : "配置格式不正确";
                if (msg.contains("网段") || msg.contains("CIDR")) {
                    allowCidrsField.setError(msg);
                } else if (selectedMode == ConnectionConfig.Mode.EXTERNAL) {
                    externalField.setError(msg);
                } else {
                    lanField.setError(msg);
                }
                toast(msg);
            }
        });
        connect.setTextColor(color(R.color.surface));
        connect.setBackgroundTintList(android.content.res.ColorStateList.valueOf(color(R.color.accent)));
        spaceAbove(connect, 20); body.addView(connect);

        if (main != null) {
            Button cancel = button("返回当前工作台", () -> {
                pendingCaFingerprint = "";
                root.removeView(connection); connection = null;
                if (errorView == null) restorePanelTheme();
            });
            spaceAbove(cancel, 8); body.addView(cancel);
        }
        TextView footer = text("Android 客户端 · " + BuildConfig.VERSION_NAME, 12, R.color.muted, false);
        spaceAbove(footer, 24); body.addView(footer);
        connection = scroll; root.addView(scroll, fill());
    }

    private ConnectionConfig defaultInitialConfig() {
        if (BuildConfig.DEFAULT_ENDPOINT != null && !BuildConfig.DEFAULT_ENDPOINT.trim().isEmpty()) {
            try { return PairingUri.parseInput(BuildConfig.DEFAULT_ENDPOINT); }
            catch (IllegalArgumentException ignored) {}
        }
        return ConnectionConfig.empty();
    }

    private void fillConnectionForm(ConnectionConfig source) {
        if (source == null) return;
        if (lanField != null) lanField.setText(source.lanUrl);
        if (dnsField != null) dnsField.setText(source.duckdnsDomain);
        if (portField != null) portField.setText(String.valueOf(source.panelPort));
        if (allowCidrsField != null) allowCidrsField.setText(PanelEndpoint.formatAllowCidrsCsv(source.allowCidrs));
        if (externalField != null) externalField.setText(source.externalRelayUrl);
        pendingCaFingerprint = source.caFingerprint;
        selectConnectionMode(source.mode);
    }

    private void selectConnectionMode(ConnectionConfig.Mode mode) {
        selectedMode = mode == null ? ConnectionConfig.Mode.BUILTIN : mode;
        boolean builtin = selectedMode == ConnectionConfig.Mode.BUILTIN;
        if (builtinSection != null) builtinSection.setVisibility(builtin ? View.VISIBLE : View.GONE);
        if (externalSection != null) externalSection.setVisibility(builtin ? View.GONE : View.VISIBLE);
        if (builtinModeBtn != null) styleModeButton(builtinModeBtn, builtin);
        if (externalModeBtn != null) styleModeButton(externalModeBtn, !builtin);
    }

    private void styleModeButton(Button btn, boolean active) {
        btn.setMinHeight(dp(44));
        btn.setTextSize(13);
        btn.setPadding(dp(10), dp(8), dp(10), dp(8));
        btn.setBackgroundTintList(null);
        btn.setTextColor(color(active ? R.color.surface : R.color.muted));
        btn.setBackground(shape(active ? R.color.accent : R.color.panel, 12));
    }

    private void clearFormErrors() {
        if (lanField != null) lanField.setError(null);
        if (dnsField != null) dnsField.setError(null);
        if (portField != null) portField.setError(null);
        if (allowCidrsField != null) allowCidrsField.setError(null);
        if (externalField != null) externalField.setError(null);
    }

    private EditText field(String hint, int inputType, String contentDescription) {
        EditText edit = new EditText(this);
        edit.setSingleLine(true);
        edit.setTextSize(15);
        edit.setInputType(inputType);
        edit.setHint(hint);
        edit.setTextColor(color(R.color.ink));
        edit.setHintTextColor(color(R.color.muted));
        edit.setPadding(dp(14), dp(14), dp(14), dp(14));
        edit.setBackground(shape(R.color.panel, 14));
        edit.setContentDescription(contentDescription);
        return edit;
    }

    private void launchScanner(boolean fromRelay) {
        scannerFromRelay = fromRelay;
        hideIme();
        new IntentIntegrator(this).setDesiredBarcodeFormats(Collections.singletonList(IntentIntegrator.QR_CODE))
            .setCaptureActivity(ScanActivity.class)
            .setPrompt("扫描电脑提供的工作台二维码")
            .setBeepEnabled(false).setOrientationLocked(false).initiateScan();
    }

    private void openFromConfig() {
        entry = endpoint = config.entryEndpoint();
        openPanel(config.entryUrl());
    }

    private void relocatePanel() {
        if (config == null || !config.isConfigured()) {
            showConnection();
            return;
        }
        openFromConfig();
    }

    private void openPanel(String url) {
        hideIme();
        closeCustomView();
        if (fileChooser != null) { fileChooser.onReceiveValue(null); fileChooser = null; }
        closeChildren();
        if (themeScript != null) {
            if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) themeScript.remove();
            themeScript = null;
        }
        if (main != null) { main.destroy(); main = null; }
        if (browser != null) root.removeView(browser);
        errorView = null;
        sslErrorShown = false;
        browser = new FrameLayout(this);
        root.addView(browser, 0, fill());
        main = createWebView(true);
        browser.addView(main, fill());
        restorePanelTheme();
        progress = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        FrameLayout.LayoutParams bar = new FrameLayout.LayoutParams(-1, dp(3), Gravity.TOP);
        browser.addView(progress, bar);
        String targetUrl = (url != null && endpoint.contains(url)) ? url : config.entryUrl();
        main.loadUrl(targetUrl);
    }

    private WebView createWebView(boolean primary) {
        WebView web = new WebView(this);
        web.setBackgroundColor(color(R.color.surface));
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true); settings.setDomStorageEnabled(true);
        settings.setSupportMultipleWindows(true); settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setUseWideViewPort(true); settings.setLoadWithOverviewMode(true);
        settings.setAllowFileAccess(false); settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setMediaPlaybackRequiresUserGesture(true);
        // TmuxPanelAndroid: what a panel from before the rename recognizes.
        settings.setUserAgentString(settings.getUserAgentString() + " AnymuxAndroid/" + BuildConfig.VERSION_NAME
            + " TmuxPanelAndroid/" + BuildConfig.VERSION_NAME);
        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, false);
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG);
        if (primary) installBridge(web);
        web.setWebViewClient(new WebViewClient() {
            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                if (assetLoader != null && request != null && request.getUrl() != null) {
                    Uri uri = request.getUrl();
                    if ("https".equalsIgnoreCase(uri.getScheme())
                            && PanelEndpoint.BUILTIN_HOST.equalsIgnoreCase(uri.getHost())) {
                        String path = uri.getPath();
                        if ("/relay".equals(path) || "/relay/".equals(path)) {
                            uri = uri.buildUpon().path("/relay/index.html").build();
                        }
                        WebResourceResponse local = assetLoader.shouldInterceptRequest(uri);
                        if (local != null) return local;
                    }
                }
                return super.shouldInterceptRequest(view, request);
            }
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                if (!request.isForMainFrame()) return false;
                String url = request.getUrl().toString();
                if (endpoint.contains(url) || (!primary && (url.startsWith("blob:") || url.equals("about:blank")))) return false;
                if (primary && entry.contains(url)) {
                    endpoint = entry; installBridge(view); return false;
                }
                // Allow trusted panel origin to write #store= back to local built-in jump page.
                if (primary && config != null && config.isBuiltin() && PanelEndpoint.BUILTIN_ENTRY.contains(url)) {
                    entry = PanelEndpoint.BUILTIN_ENTRY;
                    endpoint = entry;
                    installBridge(view);
                    return false;
                }
                PanelEndpoint resolved = primary && endpoint.sameOrigin(entry.url())
                    ? entry.bootstrapTarget(view.getUrl(), url, request.hasGesture(),
                        config != null ? config.allowedDirectHost() : null,
                        config != null ? config.allowCidrs : Collections.emptyList())
                    : null;
                if (resolved != null) { endpoint = resolved; installBridge(view); return false; }
                openExternal(url);
                if (!primary) closeChild(view);
                return true;
            }
            @Override public void onPageStarted(WebView view, String url, android.graphics.Bitmap icon) {
                if (view == main) sslErrorShown = false;
                if (view == main && entry.contains(url) && !endpoint.sameOrigin(entry.url())) {
                    endpoint = entry; installBridge(view);
                }
                if (view == main && errorView != null) { browser.removeView(errorView); errorView = null; }
            }
            @Override public void onPageFinished(WebView view, String url) {
                CookieManager.getInstance().flush();
                if (view == main && endpoint.contains(url)) {
                    android.webkit.WebBackForwardList history = view.copyBackForwardList();
                    int previous = history.getCurrentIndex() - 1;
                    // Logging in may leave a previous /login.html entry; clear it so Back
                    // never falls back into a login-redirect loop.
                    String currentPath = url != null ? Uri.parse(url).getPath() : null;
                    android.webkit.WebHistoryItem prevItem = previous >= 0 ? history.getItemAtIndex(previous) : null;
                    String prevUrl = prevItem != null ? prevItem.getUrl() : null;
                    String prevPath = prevUrl != null ? Uri.parse(prevUrl).getPath() : null;
                    if (currentPath != null && !currentPath.endsWith("/login.html")
                            && prevUrl != null && endpoint.contains(prevUrl)
                            && prevPath != null && prevPath.endsWith("/login.html")) view.clearHistory();
                    view.evaluateJavascript("window.__tmuxAndroidTheme="
                        + JSONObject.quote(preferences.getString("theme", "misty-ink")) + ";" + nativeScript, null);
                }
            }
            @Override public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (view == main && request.isForMainFrame()) {
                    if (sslErrorShown || (error != null && error.getErrorCode() == WebViewClient.ERROR_FAILED_SSL_HANDSHAKE)) return;
                    showError("暂时无法连接工作台", "请确认手机与电脑在同一网络，且电脑上的面板服务已启动。", view);
                }
            }
            @Override public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                handler.cancel();
                if (view == main && endpoint.sameOrigin(error.getUrl())) {
                    sslErrorShown = true;
                    String hint = hasBundledCa
                        ? "当前证书与内置 CA 不匹配或电脑 IP 刚刚变更，请重新定位工作台或重新安装最新 CA。"
                        : "请安装电脑面板的本地 CA 证书，或使用带有效证书的 HTTPS 地址。";
                    showError("连接证书未通过验证", hint, view);
                }
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override public void onProgressChanged(WebView view, int percent) {
                if (primary && progress != null) { progress.setProgress(percent); progress.setVisibility(percent == 100 ? View.GONE : View.VISIBLE); }
            }
            @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (!primary || !endpoint.contains(view.getUrl())) { callback.onReceiveValue(null); return true; }
                if (fileChooser != null) fileChooser.onReceiveValue(null);
                fileChooser = callback;
                try { startActivityForResult(FileChooserSupport.createChooserIntent(params), PICK_FILE); }
                catch (Exception e) { fileChooser.onReceiveValue(null); fileChooser = null; toast("没有可用的文件选择器"); }
                return true;
            }
            @Override public boolean onCreateWindow(WebView view, boolean dialog, boolean gesture, Message result) {
                if (!gesture || children.size() >= 4 || !endpoint.contains(view.getUrl())) return false;
                WebView child = createWebView(false);
                showChild(child);
                ((WebView.WebViewTransport) result.obj).setWebView(child);
                result.sendToTarget(); return true;
            }
            @Override public void onCloseWindow(WebView view) { closeChild(view); }
            @Override public void onShowCustomView(View view, CustomViewCallback callback) {
                if (customView != null) { callback.onCustomViewHidden(); return; }
                customView = view; customViewCallback = callback; root.addView(view, fill());
            }
            @Override public void onHideCustomView() { closeCustomView(); }
        });
        web.setDownloadListener((url, userAgent, disposition, mime, length) -> {
            if (endpoint.contains(url) && !endpoint.isBuiltinRelay()) saveDownload(null, url, URLUtil.guessFileName(url, disposition, mime), mime);
            else toast("请从文件预览的下载菜单保存文件");
        });
        return web;
    }

    private void installBridge(WebView web) {
        if (themeScript != null) {
            if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) themeScript.remove();
            themeScript = null;
        }
        String themeId = preferences.getString("theme", "misty-ink");
        boolean isBuiltinOrigin = endpoint.isBuiltinRelay();
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            String startScript = isBuiltinOrigin
                ? config.buildBuiltinRelayStartScript(themeId, hasBundledCa, bundledCaFingerprint)
                : config.buildPanelStartScript(themeId);
            themeScript = WebViewCompat.addDocumentStartJavaScript(web, startScript, Collections.singleton(endpoint.origin()));
        }
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return;
        WebViewCompat.removeWebMessageListener(web, "TmuxAndroid");
        WebViewCompat.addWebMessageListener(web, "TmuxAndroid", Collections.singleton(endpoint.origin()),
            (view, message, origin, isMainFrame, reply) -> {
                if (view != main || !isMainFrame || !endpoint.sameOrigin(origin.toString()) || !endpoint.contains(view.getUrl())) return;
                handleMessage(message.getData(), origin.toString());
            });
    }

    private void handleMessage(String raw, String origin) {
        if (raw == null || raw.length() > 24 * 1024 * 1024) return;
        boolean fromBuiltin = PanelEndpoint.BUILTIN_ENTRY.sameOrigin(origin);
        try {
            JSONObject value = new JSONObject(raw);
            String type = value.optString("type");
            if (fromBuiltin) {
                switch (type) {
                    case "saveLastEndpoint": {
                        ConnectionConfig next = config.withLastLanUrl(value.optString("url"));
                        if (next != config) {
                            config = next;
                            config.save(configStore);
                        }
                        return;
                    }
                    case "saveConnectionConfig": {
                        List<String> incomingAllowCidrs = extractAllowCidrsFromMessage(value);
                        ConnectionConfig next = config.withManualBuiltinUpdate(
                            value.optString("lanUrl"),
                            value.optString("duckdnsDomain"),
                            value.optInt("port", config.panelPort),
                            value.optString("caFingerprint"),
                            incomingAllowCidrs
                        );
                        config = next;
                        config.save(configStore);
                        entry = endpoint = config.entryEndpoint();
                        if (main != null) {
                            installBridge(main);
                            main.loadUrl(config.entryUrl());
                        }
                        return;
                    }
                    case "openScanner":
                        launchScanner(true);
                        return;
                    case "openNativeSettings":
                    case "settings":
                        showConnection();
                        return;
                    case "notice":
                        toast(value.optString("text").substring(0, Math.min(200, value.optString("text").length())));
                        return;
                    case "theme":
                        applyThemeMessage(value);
                        return;
                    default:
                        return;
                }
            }

            switch (type) {
                case "settings": showClientMenu(); break;
                case "openNativeSettings": showConnection(); break;
                case "relocate": relocatePanel(); break;
                case "notice": toast(value.optString("text").substring(0, Math.min(200, value.optString("text").length()))); break;
                case "theme": applyThemeMessage(value); break;
                case "clipboard":
                    ClipboardManager clipboard = (ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
                    if (value.has("text") && value.optString("text").length() <= 1024 * 1024) {
                        if (clipboard != null) clipboard.setPrimaryClip(ClipData.newPlainText("Anymux", value.optString("text")));
                    } else if (value.has("pngBase64")) {
                        String pngBase64 = value.getString("pngBase64");
                        io.execute(() -> {
                            try {
                                byte[] bytes = decode(pngBase64);
                                File folder = new File(getCacheDir(), "exports"); folder.mkdirs();
                                File file = new File(folder, "clipboard.png");
                                try (OutputStream out = new java.io.FileOutputStream(file)) { out.write(bytes); }
                                Uri uri = FileProvider.getUriForFile(this, getPackageName() + ".files", file);
                                runOnUiThread(() -> {
                                    if (isFinishing() || isDestroyed()) return;
                                    ClipboardManager cm = (ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
                                    if (cm != null) cm.setPrimaryClip(ClipData.newUri(getContentResolver(), "PNG", uri));
                                });
                            } catch (Exception e) {
                                runOnUiThread(() -> { if (!isFinishing() && !isDestroyed()) toast("这次操作未完成，请重试"); });
                            }
                        });
                    }
                    break;
                case "download": saveDownload(decode(value.getString("data")), null, value.optString("name", "download"), value.optString("mime", "application/octet-stream")); break;
                case "downloadUrl":
                    String url = value.getString("url");
                    if (endpoint.contains(url)) saveDownload(null, url, value.optString("name", "download"), "application/octet-stream");
                    break;
                default: break;
            }
        } catch (Exception e) { toast("这次操作未完成，请重试"); }
    }

    private static List<String> extractAllowCidrsFromMessage(JSONObject value) {
        if (value == null || !value.has("allowCidrs") || value.isNull("allowCidrs")) {
            return null;
        }
        Object raw = value.opt("allowCidrs");
        if (raw instanceof JSONArray) {
            JSONArray array = (JSONArray) raw;
            List<String> items = new ArrayList<>(array.length());
            for (int i = 0; i < array.length(); i++) {
                Object item = array.opt(i);
                if (!(item instanceof String)) {
                    throw new IllegalArgumentException("允许的内网网段格式无效");
                }
                items.add((String) item);
            }
            return PanelEndpoint.parseAllowCidrsStrict(items);
        }
        if (raw instanceof String) {
            return PanelEndpoint.parseAllowCidrsCsvStrict((String) raw);
        }
        throw new IllegalArgumentException("允许的内网网段格式无效");
    }

    private void applyThemeMessage(JSONObject value) {
        String themeId = value.optString("id");
        if (themeId.matches("[a-z0-9-]{1,64}")) preferences.edit().putString("theme", themeId).apply();
        String bg = value.optString("background");
        String fg = value.optString("foreground");
        if (bg.matches("#[0-9a-fA-F]{6}") && fg.matches("#[0-9a-fA-F]{6}")) {
            panelThemeBg = bg;
            panelThemeFg = fg;
            if (connection == null && errorView == null) updateTheme(bg, fg);
        }
    }

    private byte[] decode(String data) {
        if (data.length() > 23 * 1024 * 1024) throw new IllegalArgumentException("File too large");
        byte[] bytes = Base64.decode(data, Base64.DEFAULT);
        if (bytes.length > 16 * 1024 * 1024) throw new IllegalArgumentException("File too large");
        return bytes;
    }

    private void saveDownload(byte[] bytes, String url, String name, String mime) {
        if (pendingBytes != null || pendingUrl != null) { toast("请先完成当前文件保存"); return; }
        pendingBytes = bytes; pendingUrl = url;
        Intent save = new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE);
        save.setType(mime != null && mime.contains("/") ? mime.split(";")[0] : "application/octet-stream");
        String safeName = (name == null ? "" : name).replaceAll("[\\\\/\\p{Cntrl}]", "_").trim();
        if (safeName.isEmpty()) safeName = "download";
        if (safeName.length() > 160) safeName = safeName.substring(0, 160);
        save.putExtra(Intent.EXTRA_TITLE, safeName);
        try { startActivityForResult(save, SAVE_FILE); }
        catch (Exception e) { pendingBytes = null; pendingUrl = null; toast("没有可用的文件保存位置"); }
    }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        IntentResult scan = IntentIntegrator.parseActivityResult(request, result, data);
        if (scan != null) {
            boolean fromRelay = scannerFromRelay;
            scannerFromRelay = false;
            if (scan.getContents() != null) {
                try {
                    List<String> existingAllowCidrs = config != null ? config.allowCidrs : Collections.emptyList();
                    if (connection != null && allowCidrsField != null) {
                        String draftCidrs = allowCidrsField.getText().toString().replace('，', ',').trim();
                        if (!draftCidrs.isEmpty()) {
                            List<String> parsedDraft = PanelEndpoint.parseAllowCidrsCsv(draftCidrs);
                            if (!parsedDraft.isEmpty()) existingAllowCidrs = parsedDraft;
                        }
                    }
                    PairingUri parsed = PairingUri.parse(scan.getContents(), existingAllowCidrs);
                    ConnectionConfig base = config != null
                        ? new ConnectionConfig(config.mode, config.lanUrl, config.duckdnsDomain, config.panelPort, config.caFingerprint, config.externalRelayUrl, existingAllowCidrs)
                        : new ConnectionConfig(ConnectionConfig.Mode.BUILTIN, "", "", PairingUri.DEFAULT_PORT, "", "", existingAllowCidrs);
                    ConnectionConfig scanned = base.applyPairingUri(parsed);
                    if (fromRelay || connection == null) {
                        config = scanned;
                        config.save(configStore);
                        toast("已识别配对信息，正在连接工作台");
                        openFromConfig();
                    } else {
                        fillConnectionForm(scanned);
                        toast("已识别配对信息，点击「连接工作台」完成配置");
                    }
                } catch (IllegalArgumentException e) {
                    toast(e.getMessage() != null ? e.getMessage() : "二维码不是有效的工作台链接");
                }
            }
            return;
        }
        if (request == PICK_FILE && fileChooser != null) {
            Uri[] picked = FileChooserSupport.extractResultUris(result, data);
            fileChooser.onReceiveValue(picked);
            fileChooser = null;
        }
        if (request == SAVE_FILE) {
            byte[] bytes = pendingBytes; String url = pendingUrl;
            pendingBytes = null; pendingUrl = null;
            if (result != RESULT_OK || data == null || data.getData() == null) return;
            if (bytes == null && url == null) { toast("保存已中断，请重新下载"); return; }
            Uri destination = data.getData();
            PanelEndpoint source = endpoint;
            io.execute(() -> {
                try (OutputStream out = getContentResolver().openOutputStream(destination)) {
                    if (out == null) throw new java.io.IOException("No output");
                    if (bytes != null) out.write(bytes);
                    else if (url != null) downloadUrl(source, url, out);
                    runOnUiThread(() -> toast("文件已保存"));
                } catch (Exception e) { runOnUiThread(() -> toast("保存失败，请重试")); }
            });
        }
    }

    private void downloadUrl(PanelEndpoint source, String url, OutputStream out) throws Exception {
        for (int redirects = 0; redirects < 5; redirects++) {
            if (!source.contains(url)) throw new java.io.IOException("Untrusted download");
            HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
            connection.setConnectTimeout(15000); connection.setReadTimeout(30000); connection.setInstanceFollowRedirects(false);
            String cookie = CookieManager.getInstance().getCookie(url);
            if (cookie != null) connection.setRequestProperty("Cookie", cookie);
            try {
                int status = connection.getResponseCode();
                if (status >= 300 && status < 400) { url = new URL(new URL(url), connection.getHeaderField("Location")).toString(); continue; }
                if (status < 200 || status >= 300) throw new java.io.IOException("HTTP " + status);
                try (InputStream input = connection.getInputStream()) { byte[] buffer = new byte[32768]; int n; while ((n = input.read(buffer)) != -1) out.write(buffer, 0, n); }
                return;
            } finally { connection.disconnect(); }
        }
        throw new java.io.IOException("Too many redirects");
    }

    private void showChild(WebView child) {
        children.push(child);
        if (childContainer == null) { childContainer = new FrameLayout(this); root.addView(childContainer, fill()); }
        childContainer.removeAllViews();
        LinearLayout layout = new LinearLayout(this); layout.setOrientation(LinearLayout.VERTICAL); layout.setBackgroundColor(color(R.color.surface));
        Button close = button("返回工作台", () -> closeChild(child)); layout.addView(close, new LinearLayout.LayoutParams(-1, dp(48)));
        layout.addView(child, new LinearLayout.LayoutParams(-1, 0, 1)); childContainer.addView(layout, fill());
    }

    private void closeChild(WebView child) {
        if (!children.remove(child)) return;
        if (child.getParent() instanceof ViewGroup) ((ViewGroup) child.getParent()).removeView(child);
        child.destroy();
        if (childContainer != null) { root.removeView(childContainer); childContainer = null; }
        if (!children.isEmpty()) { WebView previous = children.pop(); if (previous.getParent() instanceof ViewGroup) ((ViewGroup) previous.getParent()).removeView(previous); showChild(previous); }
    }
    private void closeChildren() { while (!children.isEmpty()) closeChild(children.peek()); }

    private void showError(String title, String description, WebView web) {
        if (browser == null) return;
        updateTheme("#F7F4EE", "#1F2429");
        if (errorView != null) browser.removeView(errorView);
        LinearLayout box = new LinearLayout(this); box.setOrientation(LinearLayout.VERTICAL); box.setGravity(Gravity.CENTER_VERTICAL);
        box.setPadding(dp(28), dp(24), dp(28), dp(24)); box.setBackgroundColor(color(R.color.surface));
        box.addView(text(title, 26, R.color.ink, true));
        TextView explanation = text(description, 15, R.color.muted, false); spaceAbove(explanation, 16); box.addView(explanation);
        Button retry = button(config != null && config.isBuiltin() ? "重新定位工作台" : "重新连接", this::relocatePanel);
        spaceAbove(retry, 24); box.addView(retry);
        Button settingsBtn = button("连接设置", this::showConnection); spaceAbove(settingsBtn, 12); box.addView(settingsBtn);
        errorView = box; browser.addView(box, fill());
    }

    private void showClientMenu() {
        new AlertDialog.Builder(this).setTitle("Android 客户端")
            .setItems(new String[]{"重新定位工作台", "连接设置", "刷新当前页", "在浏览器打开"}, (dialog, which) -> {
                if (which == 0) relocatePanel();
                else if (which == 1) showConnection();
                else if (which == 2 && main != null) main.reload();
                else if (which == 3) {
                    String browserUrl = config != null ? config.browserFallbackUrl() : "";
                    if (browserUrl.isEmpty()) toast("请先配置局域网地址或外部跳转页");
                    else openExternal(browserUrl);
                }
            }).setNegativeButton("返回", null).show();
    }

    private void back() {
        if (imeVisible) { hideIme(); return; }
        if (customView != null) { closeCustomView(); return; }
        if (connection != null) {
            if (main == null) finish();
            else {
                pendingCaFingerprint = "";
                root.removeView(connection); connection = null;
                if (errorView == null) restorePanelTheme();
            }
            return;
        }
        if (!children.isEmpty()) { closeChild(children.peek()); return; }
        if (main == null) { finish(); return; }
        if (!endpoint.contains(main.getUrl())) { main.loadUrl(endpoint.isBuiltinRelay() ? config.entryUrl() : endpoint.url()); return; }
        main.evaluateJavascript("Boolean(window.__tmuxAndroidBack && window.__tmuxAndroidBack())", handled -> {
            if (isFinishing() || isDestroyed() || main == null) return;
            if ("true".equals(handled)) return;
            if (main.canGoBack()) main.goBack();
            else new AlertDialog.Builder(this).setTitle("工作台仍在运行")
                .setMessage("关闭客户端不会结束电脑上的 tmux 会话。")
                .setPositiveButton("留在工作台", null).setNeutralButton("连接设置", (d, w) -> showConnection())
                .setNegativeButton("关闭客户端", (d, w) -> finish()).show();
        });
    }
    // API 33+ uses the platform dispatcher registered in onCreate. This override
    // remains exclusively for older Android releases without that dispatcher.
    @SuppressLint("GestureBackNavigation")
    @Override public void onBackPressed() { back(); }
    private void hideIme() { WindowInsetsControllerCompat controller = ViewCompat.getWindowInsetsController(root); if (controller != null) controller.hide(WindowInsetsCompat.Type.ime()); }
    private void closeCustomView() { if (customView != null) { root.removeView(customView); customView = null; customViewCallback.onCustomViewHidden(); customViewCallback = null; } }

    private void openExternal(String url) {
        String safe = PanelEndpoint.sanitizeExternalUrl(url);
        if (safe == null) {
            toast(PanelEndpoint.hasSensitiveFragment(url)
                ? "已拦截包含登录凭据的外部跳转"
                : "暂不支持打开这个链接");
            return;
        }
        try { startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(safe))); } catch (Exception e) { toast("没有可用的浏览器"); }
    }

    private void restorePanelTheme() {
        if (panelThemeBg != null && panelThemeFg != null) updateTheme(panelThemeBg, panelThemeFg);
        if (main != null && endpoint != null && endpoint.contains(main.getUrl())) {
            main.evaluateJavascript("document.dispatchEvent(new Event('tmux-theme-change'))", null);
        }
    }

    private void updateTheme(String background, String foreground) {
        if (background == null || foreground == null || !background.matches("#[0-9a-fA-F]{6}") || !foreground.matches("#[0-9a-fA-F]{6}")) return;
        int value = Color.parseColor(background);
        root.setBackgroundColor(value);
        if (main != null) main.setBackgroundColor(value);
        getWindow().setStatusBarColor(value);
        getWindow().setNavigationBarColor(Build.VERSION.SDK_INT < 27 ? Color.BLACK : value);
        boolean light = Color.red(value) * .2126 + Color.green(value) * .7152 + Color.blue(value) * .0722 > 145;
        WindowInsetsControllerCompat bars = WindowCompat.getInsetsController(getWindow(), root);
        bars.setAppearanceLightStatusBars(light); bars.setAppearanceLightNavigationBars(light);
    }

    @Override protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        if (main != null && endpoint != null && config != null && config.isConfigured()) {
            String safeUrl = PanelEndpoint.sanitizeSavedStateUrl(main.getUrl(), endpoint, config.entryUrl());
            if (safeUrl != null) out.putString("lastUrl", safeUrl);
        }
    }
    private void publishActivityState(String state, boolean immediate) {
        if (main == null || endpoint == null || !endpoint.contains(main.getUrl())) return;
        main.evaluateJavascript(
            "document.dispatchEvent(new CustomEvent('anymux-native-activity',{detail:{state:"
                + JSONObject.quote(state) + ",immediate:" + immediate + "}}))",
            null
        );
    }

    @Override protected void onStart() {
        super.onStart();
        publishActivityState("active", true);
    }
    @Override protected void onPause() { super.onPause(); CookieManager.getInstance().flush(); }
    @Override protected void onStop() {
        super.onStop();
        if (fileChooser == null) publishActivityState("hidden", true);
    }
    @Override protected void onDestroy() {
        if (fileChooser != null) { fileChooser.onReceiveValue(null); fileChooser = null; }
        closeChildren(); if (main != null) main.destroy(); io.shutdown(); super.onDestroy();
    }
    private TextView text(String value, int size, int color, boolean bold) {
        TextView text = new TextView(this); text.setText(value); text.setTextSize(size); text.setTextColor(color(color));
        if (bold) text.setTypeface(Typeface.DEFAULT, Typeface.BOLD); return text;
    }
    private Button button(String title, Runnable action) {
        Button button = new Button(this); button.setText(title); button.setAllCaps(false); button.setMinHeight(dp(52));
        button.setTextColor(color(R.color.ink)); button.setBackground(shape(R.color.panel, 16));
        button.setOnClickListener(v -> action.run()); return button;
    }
    private GradientDrawable shape(int color, int radius) { GradientDrawable shape = new GradientDrawable(); shape.setColor(color(color)); shape.setCornerRadius(dp(radius)); shape.setStroke(dp(1), color(R.color.line)); return shape; }
    private void spaceAbove(View view, int amount) { LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-1, -2); params.topMargin = dp(amount); view.setLayoutParams(params); }
    private FrameLayout.LayoutParams fill() { return new FrameLayout.LayoutParams(-1, -1); }
    private int dp(int value) { return Math.round(value * getResources().getDisplayMetrics().density); }
    private int color(int id) { return getColor(id); }
    private void toast(String value) { Toast.makeText(this, value, Toast.LENGTH_SHORT).show(); }
}
