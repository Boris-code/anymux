package com.anymux.app;

import android.app.Activity;
import android.content.ClipData;
import android.content.Intent;
import android.net.Uri;
import android.os.Parcelable;
import android.webkit.MimeTypeMap;
import android.webkit.WebChromeClient;

import androidx.core.content.IntentCompat;

import java.util.ArrayList;
import java.util.Collection;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.function.Function;

/** Builds file-chooser intents and collects URIs across standard and OEM Android pickers. */
final class FileChooserSupport {
    private FileChooserSupport() {}

    static Intent createChooserIntent(WebChromeClient.FileChooserParams params) {
        Intent intent = params != null ? params.createIntent() : null;
        if (intent == null) {
            intent = new Intent(Intent.ACTION_GET_CONTENT);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
        }
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        if (params != null && params.getMode() == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE) {
            intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        }
        String[] acceptTypes = params != null ? params.getAcceptTypes() : null;
        String[] mimeTypes = normalizeMimeTypes(acceptTypes, ext -> MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext));
        if (mimeTypes.length == 0) {
            intent.setType("*/*");
            intent.removeExtra(Intent.EXTRA_MIME_TYPES);
        } else if (mimeTypes.length == 1) {
            intent.setType(mimeTypes[0]);
            intent.removeExtra(Intent.EXTRA_MIME_TYPES);
        } else {
            intent.setType("*/*");
            intent.putExtra(Intent.EXTRA_MIME_TYPES, mimeTypes);
        }
        return intent;
    }

    static Uri[] extractResultUris(int resultCode, Intent data) {
        if (resultCode != Activity.RESULT_OK || data == null) return null;
        ArrayList<Uri> clipUris = new ArrayList<>();
        ClipData clip = data.getClipData();
        if (clip != null) {
            for (int i = 0; i < clip.getItemCount(); i++) {
                ClipData.Item item = clip.getItemAt(i);
                if (item != null && item.getUri() != null) clipUris.add(item.getUri());
            }
        }
        ArrayList<Uri> streamUris = readExtraStreamUris(data);
        List<Uri> merged = mergeUnique(clipUris, streamUris, data.getData());
        if (!merged.isEmpty()) return merged.toArray(new Uri[0]);
        Uri[] fallback = WebChromeClient.FileChooserParams.parseResult(resultCode, data);
        return fallback != null && fallback.length > 0 ? fallback : null;
    }

    private static ArrayList<Uri> readExtraStreamUris(Intent data) {
        ArrayList<Uri> result = new ArrayList<>();
        if (!data.hasExtra(Intent.EXTRA_STREAM)) return result;
        try {
            ArrayList<Uri> list = IntentCompat.getParcelableArrayListExtra(data, Intent.EXTRA_STREAM, Uri.class);
            if (list != null) {
                for (Uri uri : list) if (uri != null) result.add(uri);
                if (!result.isEmpty()) return result;
            }
        } catch (RuntimeException ignored) { /* OEM picker may store a single Uri or array instead */ }
        try {
            Uri single = IntentCompat.getParcelableExtra(data, Intent.EXTRA_STREAM, Uri.class);
            if (single != null) {
                result.add(single);
                return result;
            }
        } catch (RuntimeException ignored) { /* fall through */ }
        try {
            Parcelable[] array = IntentCompat.getParcelableArrayExtra(data, Intent.EXTRA_STREAM, Uri.class);
            if (array != null) {
                for (Parcelable item : array) if (item instanceof Uri) result.add((Uri) item);
            }
        } catch (RuntimeException ignored) { /* fall through */ }
        return result;
    }

    static String[] normalizeMimeTypes(String[] acceptTypes, Function<String, String> extensionToMime) {
        if (acceptTypes == null || acceptTypes.length == 0) return new String[0];
        LinkedHashSet<String> normalized = new LinkedHashSet<>();
        for (String rawEntry : acceptTypes) {
            if (rawEntry == null) continue;
            for (String token : rawEntry.split(",")) {
                String item = token.trim().toLowerCase(Locale.ROOT);
                if (item.isEmpty()) continue;
                if ("*/*".equals(item)) return new String[0];
                if (item.startsWith(".")) {
                    String ext = item.substring(1);
                    String mapped = extensionToMime != null && !ext.isEmpty() ? extensionToMime.apply(ext) : null;
                    if (mapped == null || mapped.isEmpty() || !mapped.contains("/")) return new String[0];
                    normalized.add(mapped.toLowerCase(Locale.ROOT));
                } else if (item.contains("/")) {
                    normalized.add(item);
                } else {
                    return new String[0];
                }
            }
        }
        return normalized.toArray(new String[0]);
    }

    static <T> List<T> mergeUnique(Collection<T> primary, Collection<T> secondary, T single) {
        LinkedHashSet<T> merged = new LinkedHashSet<>();
        if (primary != null) for (T item : primary) if (item != null) merged.add(item);
        if (secondary != null) for (T item : secondary) if (item != null) merged.add(item);
        if (single != null) merged.add(single);
        return new ArrayList<>(merged);
    }
}
