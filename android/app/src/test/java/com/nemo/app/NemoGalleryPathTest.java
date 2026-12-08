package com.nemo.app;

import static org.junit.Assert.*;

import java.util.HashSet;
import java.util.Set;
import org.junit.Test;

public class NemoGalleryPathTest {

    @Test
    public void normalizeRelPath_stripsSlashesAndBackslashes() {
        assertEquals("DCIM/Camera", NemoGalleryPlugin.normalizeRelPath("/DCIM\\Camera/"));
        assertEquals("", NemoGalleryPlugin.normalizeRelPath("  /  "));
        assertEquals("", NemoGalleryPlugin.normalizeRelPath(null));
    }

    @Test
    public void splitSafDestination_handlesNestedSubpath() {
        String[] rootOnly = NemoGalleryPlugin.splitSafDestination("content://tree/abc");
        assertEquals("content://tree/abc", rootOnly[0]);
        assertEquals("", rootOnly[1]);

        String[] nested = NemoGalleryPlugin.splitSafDestination("content://tree/abc::Taxes/2026/");
        assertEquals("content://tree/abc", nested[0]);
        assertEquals("Taxes/2026", nested[1]);
    }

    @Test
    public void mediaStoreCollectionAllowlists_matchScopedStorageRules() {
        assertTrue(NemoGalleryPlugin.isMediaStoreImagePathAllowed("DCIM/Vacation"));
        assertTrue(NemoGalleryPlugin.isMediaStoreImagePathAllowed("Pictures/Screenshots"));
        assertFalse(NemoGalleryPlugin.isMediaStoreImagePathAllowed("Movies/Clips"));
        assertFalse(NemoGalleryPlugin.isMediaStoreImagePathAllowed("Download/Telegram"));
        assertFalse(NemoGalleryPlugin.isMediaStoreImagePathAllowed("Documents/Work"));

        assertTrue(NemoGalleryPlugin.isMediaStoreVideoPathAllowed("Movies/Clips"));
        assertTrue(NemoGalleryPlugin.isMediaStoreVideoPathAllowed("DCIM/Camera"));
        assertFalse(NemoGalleryPlugin.isMediaStoreVideoPathAllowed("Download"));
    }

    @Test
    public void androidProtectedPath_flagsDataAndObbOnly() {
        assertTrue(NemoGalleryPlugin.isAndroidProtectedPath("Android/data/com.whatsapp"));
        assertTrue(NemoGalleryPlugin.isAndroidProtectedPath("Android/obb"));
        assertFalse(NemoGalleryPlugin.isAndroidProtectedPath("Android/media/com.whatsapp/WhatsApp/Media"));
    }

    @Test
    public void uniqueNameFromSet_avoidsOverwrites() {
        Set<String> existing = new HashSet<>();
        existing.add("photo.jpg");
        existing.add("photo (moved).jpg");

        assertEquals("photo (moved 2).jpg", NemoGalleryPlugin.uniqueNameFromSet(existing, "photo.jpg", "moved"));
        assertEquals("notes.txt", NemoGalleryPlugin.uniqueNameFromSet(existing, "notes.txt", "moved"));
        assertEquals("notes (moved).txt", NemoGalleryPlugin.uniqueNameFromSet(existing, "notes.txt", "moved"));
    }
}
