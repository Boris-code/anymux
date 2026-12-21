package com.anymux.app;

import org.junit.Test;

import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.Map;

import static org.junit.Assert.*;

public class FileChooserSupportTest {
    @Test public void normalizesAcceptTypesAndFallsBackToWildcardForUnknownEntries() {
        Map<String, String> mimeMap = new HashMap<>();
        mimeMap.put("png", "image/png");
        mimeMap.put("jpg", "image/jpeg");

        assertArrayEquals(new String[0], FileChooserSupport.normalizeMimeTypes(null, mimeMap::get));
        assertArrayEquals(new String[0], FileChooserSupport.normalizeMimeTypes(new String[]{""}, mimeMap::get));
        assertArrayEquals(new String[0], FileChooserSupport.normalizeMimeTypes(new String[]{"image/*", "*/*"}, mimeMap::get));
        assertArrayEquals(new String[]{"image/*"}, FileChooserSupport.normalizeMimeTypes(new String[]{" IMAGE/* "}, mimeMap::get));
        assertArrayEquals(
            new String[]{"image/png", "image/jpeg"},
            FileChooserSupport.normalizeMimeTypes(new String[]{".PNG, image/jpeg", "image/png"}, mimeMap::get)
        );
        assertArrayEquals(
            new String[0],
            FileChooserSupport.normalizeMimeTypes(new String[]{".png", ".unknownext"}, mimeMap::get)
        );
    }

    @Test public void mergesClipExtraStreamAndDataUrisInOrderWithoutDuplicates() {
        assertEquals(
            Arrays.asList("content://a/1", "content://a/2", "content://a/3"),
            FileChooserSupport.mergeUnique(
                Arrays.asList("content://a/1", null, "content://a/2"),
                Arrays.asList("content://a/2", "content://a/3"),
                "content://a/1"
            )
        );
        assertEquals(
            Arrays.asList("content://miui/photo1", "content://miui/photo2"),
            FileChooserSupport.mergeUnique(
                Collections.emptyList(),
                Arrays.asList("content://miui/photo1", "content://miui/photo2"),
                null
            )
        );
        assertEquals(
            Collections.singletonList("content://doc/1"),
            FileChooserSupport.mergeUnique(Collections.emptyList(), Collections.emptyList(), "content://doc/1")
        );
        assertTrue(FileChooserSupport.mergeUnique(null, null, null).isEmpty());
    }
}
