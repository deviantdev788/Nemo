package com.nemo.app;

import android.Manifest;
import android.content.ContentResolver;
import android.content.Intent;
import android.content.ContentUris;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.media.MediaMetadataRetriever;
import android.net.Uri;
import android.os.Build;
import android.provider.MediaStore;
import android.util.Base64;
import android.util.Log;
import android.util.Size;

import android.app.Activity;
import android.app.PendingIntent;
import android.content.ContentValues;

import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.IntentSenderRequest;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.documentfile.provider.DocumentFile;

import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

@CapacitorPlugin(
    name = "NemoGallery",
    permissions = {
        @Permission(
            alias = "images",
            strings = { Manifest.permission.READ_MEDIA_IMAGES }
        ),
        @Permission(
            alias = "videos",
            strings = { Manifest.permission.READ_MEDIA_VIDEO }
        ),
        @Permission(
            alias = "selected",
            strings = { Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED }
        ),
        @Permission(
            alias = "legacy",
            strings = { Manifest.permission.READ_EXTERNAL_STORAGE }
        )
    }
)
public class NemoGalleryPlugin extends Plugin {
private final ExecutorService imageFileExecutor =
    Executors.newFixedThreadPool(2);
    private static final String TAG = "NemoGallery";

private ActivityResultLauncher<IntentSenderRequest> mediaMutationLauncher;
private ActivityResultLauncher<Intent> folderPickerLauncher;
private PluginCall pendingFolderPickerCall;

private PluginCall pendingMutationCall;
private String pendingMutationType;

private final List<Uri> pendingMutationUris = new ArrayList<>();
private final List<String> pendingRenameNames = new ArrayList<>();
private final List<Uri> pendingMoveCopiedUris = new ArrayList<>();
private JSArray pendingMoveResultItems;
private String pendingMoveTargetPath;
private final List<String> pendingMoveOriginalPaths = new ArrayList<>();

@Override
public void load() {
    super.load();

    folderPickerLauncher = getBridge().registerForActivityResult(
        new ActivityResultContracts.StartActivityForResult(),
        result -> {
            PluginCall call = pendingFolderPickerCall;
            pendingFolderPickerCall = null;
            if (call == null) return;
            if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null) {
                JSObject cancelled = new JSObject();
                cancelled.put("cancelled", true);
                call.resolve(cancelled);
                return;
            }
            Uri treeUri = result.getData().getData();
            if (treeUri == null) {
                call.reject("No folder was selected.");
                return;
            }
            int resultFlags = result.getData().getFlags();
            int persistableFlags = resultFlags & (
                Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION
            );
            try {
                if (persistableFlags != 0) {
                    getContext().getContentResolver().takePersistableUriPermission(
                        treeUri,
                        persistableFlags
                    );
                }
            } catch (Exception permissionError) {
                Log.w(TAG, "Could not persist folder permission", permissionError);
            }
            DocumentFile folder = DocumentFile.fromTreeUri(getContext(), treeUri);
            boolean persisted = false;
            for (android.content.UriPermission permission : getContext().getContentResolver().getPersistedUriPermissions()) {
                if (treeUri.equals(permission.getUri()) && permission.isReadPermission() && permission.isWritePermission()) {
                    persisted = true;
                    break;
                }
            }
            if (!persisted || folder == null || !folder.isDirectory() || !folder.canWrite()) {
                call.reject("Android did not grant persistent write access to this folder. Please select it again and allow access.");
                return;
            }
            JSObject response = new JSObject();
            response.put("uri", "saf:" + treeUri.toString());
            response.put("name", folder.getName() != null ? folder.getName() : "Selected folder");
            response.put("success", true);
            response.put("persisted", true);
            call.resolve(response);
        }
    );

    mediaMutationLauncher = getBridge().registerForActivityResult(
        new ActivityResultContracts.StartIntentSenderForResult(),
        result -> {
            PluginCall call = pendingMutationCall;
            String type = pendingMutationType;

            List<Uri> uris = new ArrayList<>(pendingMutationUris);
            List<String> names = new ArrayList<>(pendingRenameNames);
            List<Uri> moveCopiedUris = new ArrayList<>(pendingMoveCopiedUris);
            JSArray moveResultItems = pendingMoveResultItems;
            String moveTargetPath = pendingMoveTargetPath;
            List<String> moveOriginalPaths = new ArrayList<>(pendingMoveOriginalPaths);

            pendingMutationCall = null;
            pendingMutationType = null;
            pendingMutationUris.clear();
            pendingRenameNames.clear();
            pendingMoveCopiedUris.clear();
            pendingMoveResultItems = null;
            pendingMoveTargetPath = null;
            pendingMoveOriginalPaths.clear();

            if (call == null) return;

            if (result.getResultCode() != Activity.RESULT_OK) {
                // Move copies are created before Android's delete confirmation.
                // If the user cancels, remove the temporary destination copies.
                if ("move-delete".equals(type)) {
                    ContentResolver resolver = getContext().getContentResolver();
                    for (Uri copiedUri : moveCopiedUris) {
                        try { deleteDocumentUri(copiedUri); }
                        catch (Exception cleanupError) {
                            Log.e(TAG, "Could not clean cancelled move copy", cleanupError);
                        }
                    }
                }
                JSObject response = new JSObject();
                response.put("success", false);
                response.put("cancelled", true);
                call.resolve(response);
                return;
            }

            try {
                if ("rename".equals(type)) {
                    ContentResolver resolver =
                        getContext().getContentResolver();

                    JSArray renamedItems = new JSArray();

                    for (int i = 0; i < uris.size(); i++) {
                        ContentValues values = new ContentValues();
                        values.put(
                            MediaStore.MediaColumns.DISPLAY_NAME,
                            names.get(i)
                        );

                        int updated = resolver.update(
                            uris.get(i),
                            values,
                            null,
                            null
                        );

                        if (updated <= 0) {
                            throw new Exception(
                                "Android could not rename " + names.get(i)
                            );
                        }

                        JSObject renamed = new JSObject();
                        renamed.put("uri", uris.get(i).toString());
                        renamed.put("name", names.get(i));
                        renamedItems.put(renamed);
                    }

                    JSObject response = new JSObject();
                    response.put("success", true);
                    response.put("items", renamedItems);
                    call.resolve(response);

                } else if ("delete".equals(type)) {
                    JSArray deletedUris = new JSArray();

                    for (Uri uri : uris) {
                        deletedUris.put(uri.toString());
                    }

                    JSObject response = new JSObject();
                    response.put("success", true);
                    response.put("deleted", deletedUris);
                    call.resolve(response);

                } else if ("move-delete".equals(type)) {
                    // Android's createDeleteRequest has already removed the originals
                    // after the user approved. Destination copies are the moved items.
                    JSObject response = new JSObject();
                    response.put("success", true);
                    response.put("items", moveResultItems == null ? new JSArray() : moveResultItems);
                    call.resolve(response);
                } else if ("move-path".equals(type)) {
                    ContentResolver resolver = getContext().getContentResolver();
                    JSArray movedItems = new JSArray();
                    List<Integer> changedIndexes = new ArrayList<>();
                    try {
                        for (int i = 0; i < uris.size(); i++) {
                            Uri itemUri = uris.get(i);
                            ContentValues values = new ContentValues();
                            values.put(MediaStore.MediaColumns.RELATIVE_PATH, moveTargetPath);

                            try {
                                int updated = resolver.update(itemUri, values, null, null);
                                if (updated <= 0) {
                                    throw new Exception("MediaStore update returned 0 rows.");
                                }
                                // Record immediately so a later item failure can roll this item back.
                                changedIndexes.add(i);

                                String name = "Media";
                                String actualPath = null;
                                try (Cursor c = resolver.query(itemUri,
                                        new String[]{MediaStore.MediaColumns.DISPLAY_NAME, MediaStore.MediaColumns.RELATIVE_PATH},
                                        null, null, null)) {
                                    if (c != null && c.moveToFirst()) {
                                        name = c.getString(0);
                                        actualPath = c.getString(1);
                                    }
                                }
                                if (actualPath == null || !moveTargetPath.equals(actualPath)) {
                                    throw new Exception("MediaStore path verification failed. Returned path: " + actualPath);
                                }

                                JSObject item = new JSObject();
                                item.put("sourceUri", itemUri.toString());
                                item.put("uri", itemUri.toString());
                                item.put("name", name);
                                item.put("path", moveTargetPath);
                                movedItems.put(item);
                            } catch (Exception itemError) {
                                throw new Exception("Item " + (i + 1) + " (" + itemUri + ") failed moving to '"
                                    + moveTargetPath + "': " + itemError.getMessage(), itemError);
                            }
                        }
                        JSObject response = new JSObject();
                        response.put("success", true);
                        response.put("items", movedItems);
                        call.resolve(response);
                    } catch (Exception moveError) {
                        // Roll back already-updated rows to their original folders.
                        for (int idx : changedIndexes) {
                            try {
                                ContentValues rollback = new ContentValues();
                                rollback.put(MediaStore.MediaColumns.RELATIVE_PATH, moveOriginalPaths.get(idx));
                                resolver.update(uris.get(idx), rollback, null, null);
                            } catch (Exception rollbackError) {
                                Log.e(TAG, "Move rollback failed for " + uris.get(idx) + " to original path " + moveOriginalPaths.get(idx), rollbackError);
                            }
                        }
                        throw moveError;
                    }
                }

            } catch (Exception error) {
                Log.e(TAG, "Media operation failed", error);
                call.reject(
                    "Media operation failed: " + error.getMessage(),
                    error
                );
            }
        }
    );
}

private void launchMediaMutation(
    PluginCall call,
    String type,
    PendingIntent pendingIntent,
    List<Uri> uris,
    List<String> names
) {
    if (mediaMutationLauncher == null) {
        call.reject("Android media confirmation is not available.");
        return;
    }

    if (pendingMutationCall != null) {
        call.reject("Another media operation is already running.");
        return;
    }

    pendingMutationCall = call;
    pendingMutationType = type;

    pendingMutationUris.clear();
    pendingMutationUris.addAll(uris);

    pendingRenameNames.clear();
    pendingRenameNames.addAll(names);

    try {
        IntentSenderRequest request =
            new IntentSenderRequest.Builder(
                pendingIntent.getIntentSender()
            ).build();

        mediaMutationLauncher.launch(request);

    } catch (Exception error) {
        // If the Android delete-confirmation dialog could not be launched,
        // remove the already-created destination copies for this Move.
        if ("move-delete".equals(type)) {
            ContentResolver resolver = getContext().getContentResolver();
            for (Uri copiedUri : new ArrayList<>(pendingMoveCopiedUris)) {
                try { deleteDocumentUri(copiedUri); }
                catch (Exception cleanupError) { Log.e(TAG, "Could not clean failed move", cleanupError); }
            }
        }
        pendingMutationCall = null;
        pendingMutationType = null;
        pendingMutationUris.clear();
        pendingRenameNames.clear();
        pendingMoveCopiedUris.clear();
        pendingMoveResultItems = null;
        pendingMoveTargetPath = null;
        pendingMoveOriginalPaths.clear();

        call.reject(
            "Could not open Android media confirmation: "
                + error.getMessage(),
            error
        );
    }
}

@PluginMethod
public void renameMedia(PluginCall call) {
    if (Build.VERSION.SDK_INT < 30) {
        call.unavailable(
            "Renaming shared media requires Android 11 or newer."
        );
        return;
    }

    try {
        JSArray items = call.getArray("items");

        if (items == null || items.length() == 0) {
            call.reject("No media items were provided.");
            return;
        }

        List<Uri> uris = new ArrayList<>();
        List<String> names = new ArrayList<>();

        for (int i = 0; i < items.length(); i++) {
            JSONObject item = items.getJSONObject(i);

            String uriValue = item.optString("uri", "");
            String name = item.optString("name", "").trim();

            if (uriValue.isEmpty() || name.isEmpty()) {
                throw new Exception(
                    "A media URI and new filename are required."
                );
            }

            Uri uri = Uri.parse(uriValue);

            if (!"content".equals(uri.getScheme())) {
                throw new Exception("Invalid media URI.");
            }

            uris.add(uri);
            names.add(name);
        }

        PendingIntent request = MediaStore.createWriteRequest(
            getContext().getContentResolver(),
            uris
        );

        launchMediaMutation(
            call,
            "rename",
            request,
            uris,
            names
        );

    } catch (Exception error) {
        Log.e(TAG, "Could not request media rename", error);
        call.reject(
            "Could not request media rename: " + error.getMessage(),
            error
        );
    }
}

@PluginMethod
public void deleteMedia(PluginCall call) {
    if (Build.VERSION.SDK_INT < 30) {
        call.unavailable(
            "Deleting shared media requires Android 11 or newer."
        );
        return;
    }

    try {
        JSArray values = call.getArray("uris");

        if (values == null || values.length() == 0) {
            call.reject("No media URIs were provided.");
            return;
        }

        List<Uri> uris = new ArrayList<>();

        for (int i = 0; i < values.length(); i++) {
            String uriValue = values.getString(i);

            if (uriValue == null || uriValue.trim().isEmpty()) {
                throw new Exception("An invalid media URI was provided.");
            }

            Uri uri = Uri.parse(uriValue);

            if (!"content".equals(uri.getScheme())) {
                throw new Exception("Invalid media URI.");
            }

            uris.add(uri);
        }

        PendingIntent request = MediaStore.createDeleteRequest(
            getContext().getContentResolver(),
            uris
        );

        launchMediaMutation(
            call,
            "delete",
            request,
            uris,
            new ArrayList<>()
        );

    } catch (Exception error) {
        Log.e(TAG, "Could not request media deletion", error);
        call.reject(
            "Could not request media deletion: " + error.getMessage(),
            error
        );
    }
}

    @PluginMethod
    public void requestMediaPermissions(PluginCall call) {
        Log.i(TAG, "requestMediaPermissions called. SDK=" + Build.VERSION.SDK_INT);

        try {
            if (Build.VERSION.SDK_INT >= 34) {
                requestPermissionForAliases(
                    new String[]{"images", "videos", "selected"},
                    call,
                    "permissionsResult"
                );
            } else if (Build.VERSION.SDK_INT >= 33) {
                requestPermissionForAliases(
                    new String[]{"images", "videos"},
                    call,
                    "permissionsResult"
                );
            } else {
                requestPermissionForAlias("legacy", call, "permissionsResult");
            }
        } catch (Exception error) {
            Log.e(TAG, "Could not start media permission request", error);
            call.reject(
                "Could not start media permission request: " + error.getMessage(),
                error
            );
        }
    }

    @PermissionCallback
    private void permissionsResult(PluginCall call) {
        Log.i(TAG, "Android permission callback received.");

        try {
            boolean images = Build.VERSION.SDK_INT >= 33
                && getContext().checkSelfPermission(
                    Manifest.permission.READ_MEDIA_IMAGES
                ) == PackageManager.PERMISSION_GRANTED;

            boolean videos = Build.VERSION.SDK_INT >= 33
                && getContext().checkSelfPermission(
                    Manifest.permission.READ_MEDIA_VIDEO
                ) == PackageManager.PERMISSION_GRANTED;

            boolean selected = Build.VERSION.SDK_INT >= 34
                && getContext().checkSelfPermission(
                    Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED
                ) == PackageManager.PERMISSION_GRANTED;

            boolean legacy = Build.VERSION.SDK_INT < 33
                && getContext().checkSelfPermission(
                    Manifest.permission.READ_EXTERNAL_STORAGE
                ) == PackageManager.PERMISSION_GRANTED;

            JSObject result = new JSObject();
            result.put("granted", images || videos || selected || legacy);
            result.put("images", images);
            result.put("videos", videos);
            result.put("selected", selected);
            result.put("legacy", legacy);
            result.put("sdkInt", Build.VERSION.SDK_INT);

            Log.i(
                TAG,
                "Permission result: images=" + images
                    + ", videos=" + videos
                    + ", selected=" + selected
                    + ", legacy=" + legacy
            );
            call.resolve(result);
        } catch (Exception error) {
            Log.e(TAG, "Failed while checking permission result", error);
            call.reject(
                "Failed while checking media permissions: " + error.getMessage(),
                error
            );
        }
    }

    private boolean isValidMediaPath(String path) {
        if (path == null || path.trim().isEmpty()) {
            return false;
        }

        String normalized = path.trim().replace("\\", "/");

        if (normalized.startsWith("/")) {
            return false;
        }

        if (normalized.contains("../") || normalized.equals("..")) {
            return false;
        }

        if (normalized.contains("/./") || normalized.equals(".")) {
            return false;
        }

        return true;
    }

    @PluginMethod
    public void chooseDeviceFolder(PluginCall call) {
        if (pendingFolderPickerCall != null) {
            call.reject("The folder picker is already open.");
            return;
        }
        try {
            Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            intent.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
            intent.addFlags(Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
            intent.addFlags(Intent.FLAG_GRANT_PREFIX_URI_PERMISSION);
            pendingFolderPickerCall = call;
            folderPickerLauncher.launch(intent);
        } catch (Exception error) {
            pendingFolderPickerCall = null;
            call.reject("Could not open Android folder picker: " + error.getMessage(), error);
        }
    }

    @PluginMethod
    public void validateDeviceFolder(PluginCall call) {
        String uriValue = call.getString("uri");
        if (uriValue == null || uriValue.trim().isEmpty()) {
            call.reject("A folder URI is required.");
            return;
        }
        String cleanUri = uriValue.startsWith("saf:") ? uriValue.substring(4) : uriValue;
        try {
            Uri treeUri = Uri.parse(cleanUri);
            boolean persistedRead = false;
            boolean persistedWrite = false;
            for (android.content.UriPermission permission : getContext().getContentResolver().getPersistedUriPermissions()) {
                if (treeUri.equals(permission.getUri())) {
                    persistedRead = permission.isReadPermission();
                    persistedWrite = permission.isWritePermission();
                    break;
                }
            }
            DocumentFile folder = DocumentFile.fromTreeUri(getContext(), treeUri);
            boolean valid = persistedRead && persistedWrite && folder != null && folder.isDirectory() && folder.canWrite();
            JSObject response = new JSObject();
            response.put("valid", valid);
            response.put("read", persistedRead);
            response.put("write", persistedWrite);
            call.resolve(response);
        } catch (Exception error) {
            JSObject response = new JSObject();
            response.put("valid", false);
            response.put("error", error.getMessage());
            call.resolve(response);
        }
    }

    @PluginMethod
    public void getMediaFolders(PluginCall call) {
        if (Build.VERSION.SDK_INT < 29) {
            call.unavailable(
                "Listing media folders requires Android 10 or newer."
            );
            return;
        }

        try {
            ContentResolver resolver = getContext().getContentResolver();
            JSArray folders = new JSArray();
            java.util.Set<String> paths = new java.util.TreeSet<>();

            Uri[] collections = {
                MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
                MediaStore.Video.Media.EXTERNAL_CONTENT_URI
            };

            for (Uri collection : collections) {
                try (
                    Cursor cursor = resolver.query(
                        collection,
                        new String[]{
                            MediaStore.MediaColumns.RELATIVE_PATH
                        },
                        null,
                        null,
                        null
                    )
                ) {
                    if (cursor == null) continue;

                    int pathIndex = cursor.getColumnIndex(
                        MediaStore.MediaColumns.RELATIVE_PATH
                    );

                    if (pathIndex < 0) continue;

                    while (cursor.moveToNext()) {
                        String path = cursor.getString(pathIndex);

                        if (path != null && !path.trim().isEmpty()) {
                            paths.add(path);
                        }
                    }
                }
            }

            for (String path : paths) {
                String cleanPath = path.replaceAll("/+$", "");
                int lastSlash = cleanPath.lastIndexOf("/");
                String name = cleanPath.substring(lastSlash + 1);

                JSObject folder = new JSObject();
                folder.put("path", path);
                folder.put("name", name);
                folders.put(folder);
            }

            JSObject result = new JSObject();
            result.put("folders", folders);
            call.resolve(result);

        } catch (Exception error) {
            Log.e(TAG, "Could not list media folders", error);
            call.reject(
                "Could not list media folders: " + error.getMessage(),
                error
            );
        }
    }

    @PluginMethod
    public void moveMedia(PluginCall call) {
        if (Build.VERSION.SDK_INT < 30) {
            call.unavailable("Moving shared media requires Android 11 or newer.");
            return;
        }

        JSArray inputUris = call.getArray("uris");
        String destination = call.getString("destination");

        if (inputUris == null || inputUris.length() == 0) {
            call.reject("No media items were provided.");
            return;
        }
        if (destination == null || destination.trim().isEmpty()) {
            call.reject("A destination folder is required.");
            return;
        }

        destination = destination.trim();
        if (destination.startsWith("saf:")) {
            moveToSafFolder(call, inputUris, destination.substring(4));
            return;
        }
        destination = destination.replace("\\", "/");
        while (destination.startsWith("/")) destination = destination.substring(1);
        destination = destination.replaceAll("/+$", "");
        if (!destination.endsWith("/")) destination += "/";
        if (!isValidMediaPath(destination)) {
            call.reject("Invalid destination folder path.");
            return;
        }

        final String targetPath = destination;
        final List<Uri> sourceUris = new ArrayList<>();
        final List<String> originalPaths = new ArrayList<>();
        final List<String> mediaTypes = new ArrayList<>();

        try {
            ContentResolver resolver = getContext().getContentResolver();

            // Preflight every item before requesting permission or moving anything.
            for (int i = 0; i < inputUris.length(); i++) {
                String uriValue = inputUris.getString(i);
                if (uriValue == null || !uriValue.startsWith("content://")) {
                    throw new Exception("Selected item " + (i + 1) + " has an invalid media URI.");
                }

                Uri uri = Uri.parse(uriValue);
                String mimeType;
                String originalPath;
                try (Cursor cursor = resolver.query(
                        uri,
                        new String[]{MediaStore.MediaColumns.MIME_TYPE, MediaStore.MediaColumns.RELATIVE_PATH},
                        null, null, null)) {
                    if (cursor == null || !cursor.moveToFirst()) {
                        throw new Exception("Cannot read media details for item " + (i + 1) + ".");
                    }
                    mimeType = cursor.getString(0);
                    originalPath = cursor.getString(1);
                }

                if (mimeType == null || !(mimeType.startsWith("image/") || mimeType.startsWith("video/"))) {
                    throw new Exception("Item " + (i + 1) + " is not an image or video supported by Nemo Gallery Move.");
                }

                // Do not hardcode destination folder names here. Attempt the requested
                // MediaStore RELATIVE_PATH and let Android validate it; errors are returned
                // with item URI, MIME type, and target path for diagnosis.

                sourceUris.add(uri);
                originalPaths.add(originalPath == null ? "" : originalPath);
                mediaTypes.add(mimeType);
            }

            if (pendingMutationCall != null) {
                call.reject("Another media operation is already running.");
                return;
            }

            Log.i(TAG, "Move request: count=" + sourceUris.size() + ", destination=" + targetPath
                + ", types=" + mediaTypes);

            PendingIntent writeRequest = MediaStore.createWriteRequest(resolver, sourceUris);
            pendingMoveTargetPath = targetPath;
            pendingMoveOriginalPaths.clear();
            pendingMoveOriginalPaths.addAll(originalPaths);
            launchMediaMutation(call, "move-path", writeRequest, sourceUris, java.util.Collections.emptyList());

        } catch (Exception e) {
            pendingMoveTargetPath = null;
            pendingMoveOriginalPaths.clear();
            Log.e(TAG, "Move preflight/request failed. Destination=" + targetPath, e);
            call.reject("Move could not be prepared: " + e.getMessage(), e);
        }
    }

    private void moveToSafFolder(PluginCall call, JSArray values, String treeUriText) {
        if (Build.VERSION.SDK_INT < 30) {
            call.unavailable("Moving shared media requires Android 11 or newer.");
            return;
        }
        if (pendingMutationCall != null) {
            call.reject("Another media operation is already running.");
            return;
        }

        imageFileExecutor.execute(() -> {
            List<Uri> created = new ArrayList<>();
            List<Uri> sources = new ArrayList<>();
            JSArray resultItems = new JSArray();
            try {
                Uri treeUri = Uri.parse(treeUriText);
                boolean hasWriteGrant = false;
                for (android.content.UriPermission permission : getContext().getContentResolver().getPersistedUriPermissions()) {
                    if (treeUri.equals(permission.getUri()) && permission.isReadPermission() && permission.isWritePermission()) {
                        hasWriteGrant = true;
                        break;
                    }
                }
                if (!hasWriteGrant) throw new Exception("Folder access has expired. Choose the destination folder again.");

                DocumentFile folder = DocumentFile.fromTreeUri(getContext(), treeUri);
                if (folder == null || !folder.isDirectory() || !folder.canWrite()) {
                    throw new Exception("Selected destination folder is not writable.");
                }

                ContentResolver resolver = getContext().getContentResolver();
                for (int i = 0; i < values.length(); i++) {
                    String uriValue = values.getString(i);
                    if (uriValue == null || !uriValue.startsWith("content://")) {
                        throw new Exception("Selected item " + (i + 1) + " has an invalid media URI.");
                    }
                    Uri sourceUri = Uri.parse(uriValue);
                    String name;
                    String mime;
                    long expectedSize = -1;
                    try (Cursor cursor = resolver.query(sourceUri,
                            new String[]{MediaStore.MediaColumns.DISPLAY_NAME, MediaStore.MediaColumns.MIME_TYPE, MediaStore.MediaColumns.SIZE},
                            null, null, null)) {
                        if (cursor == null || !cursor.moveToFirst()) throw new Exception("Cannot read source item " + (i + 1) + ".");
                        name = cursor.getString(0);
                        mime = cursor.getString(1);
                        int sizeIndex = cursor.getColumnIndex(MediaStore.MediaColumns.SIZE);
                        if (sizeIndex >= 0 && !cursor.isNull(sizeIndex)) expectedSize = cursor.getLong(sizeIndex);
                    }
                    if (mime == null || !(mime.startsWith("image/") || mime.startsWith("video/"))) {
                        throw new Exception("Item " + (i + 1) + " is not a supported image or video.");
                    }
                    if (name == null || name.isEmpty()) name = "Media_" + System.currentTimeMillis();

                    String candidate = uniqueDocumentName(folder, name, "moved");
                    DocumentFile target = folder.createFile(mime, candidate);
                    if (target == null) throw new Exception("Could not create destination file: " + candidate);
                    created.add(target.getUri());

                    long copiedBytes = 0;
                    try (InputStream sourceStream = resolver.openInputStream(sourceUri);
                         OutputStream targetStream = resolver.openOutputStream(target.getUri(), "w");
                         BufferedInputStream in = sourceStream == null ? null : new BufferedInputStream(sourceStream, 256 * 1024);
                         BufferedOutputStream out = targetStream == null ? null : new BufferedOutputStream(targetStream, 256 * 1024)) {
                        if (in == null || out == null) throw new Exception("Could not open source or destination for " + name + ".");
                        byte[] buffer = new byte[256 * 1024];
                        int count;
                        while ((count = in.read(buffer)) != -1) {
                            out.write(buffer, 0, count);
                            copiedBytes += count;
                        }
                        out.flush();
                    }

                    DocumentFile saved = DocumentFile.fromSingleUri(getContext(), target.getUri());
                    long destinationSize = saved != null ? saved.length() : -1;
                    if (copiedBytes <= 0 || (expectedSize >= 0 && copiedBytes != expectedSize)
                            || (destinationSize >= 0 && destinationSize != copiedBytes)) {
                        throw new Exception("Copy verification failed for " + name + " (copied " + copiedBytes
                                + " bytes; source " + expectedSize + "; destination " + destinationSize + ").");
                    }

                    sources.add(sourceUri);
                    JSObject item = new JSObject();
                    item.put("sourceUri", sourceUri.toString());
                    item.put("uri", target.getUri().toString());
                    item.put("name", candidate);
                    item.put("path", "saf:" + treeUriText);
                    resultItems.put(item);
                }

                PendingIntent deleteRequest = MediaStore.createDeleteRequest(resolver, sources);
                getActivity().runOnUiThread(() -> {
                    pendingMoveCopiedUris.clear();
                    pendingMoveCopiedUris.addAll(created);
                    pendingMoveResultItems = resultItems;
                    launchMediaMutation(call, "move-delete", deleteRequest, sources, java.util.Collections.emptyList());
                });
            } catch (Exception e) {
                for (Uri uri : created) deleteDocumentUri(uri);
                Log.e(TAG, "SAF move copy/verification failed", e);
                getActivity().runOnUiThread(() -> call.reject("Move failed before deleting originals: " + e.getMessage(), e));
            }
        });
    }

    private String uniqueDocumentName(DocumentFile folder, String original, String marker) {
        int n = 0;
        while (true) {
            String candidate = original;
            if (n > 0) {
                int dot = original.lastIndexOf('.');
                String suffix = " (" + marker + (n == 1 ? "" : " " + n) + ")";
                candidate = dot > 0 ? original.substring(0, dot) + suffix + original.substring(dot) : original + suffix;
            }
            if (folder.findFile(candidate) == null) return candidate;
            n++;
        }
    }

    private void copyToSafFolder(PluginCall call, JSArray values, String treeUriText) {
        imageFileExecutor.execute(() -> {
            List<Uri> created = new ArrayList<>();
            JSArray resultItems = new JSArray();
            try {
                Uri treeUri = Uri.parse(treeUriText);
                DocumentFile folder = DocumentFile.fromTreeUri(getContext(), treeUri);
                if (folder == null || !folder.isDirectory() || !folder.canWrite()) throw new Exception("Selected folder is not writable.");
                ContentResolver resolver = getContext().getContentResolver();
                List<Uri> sourceUris = new ArrayList<>();
                for (int i = 0; i < values.length(); i++) {
                    String uriValue = values.getString(i);
                    if (uriValue == null || !uriValue.startsWith("content://")) throw new Exception("Invalid source media URI.");
                    Uri sourceUri = Uri.parse(uriValue);
                    String name, mime;
                    try (Cursor c = resolver.query(sourceUri, new String[]{MediaStore.MediaColumns.DISPLAY_NAME, MediaStore.MediaColumns.MIME_TYPE}, null, null, null)) {
                        if (c == null || !c.moveToFirst()) throw new Exception("Could not read source media details.");
                        name = c.getString(0); mime = c.getString(1);
                    }
                    if (name == null || name.isEmpty()) name = "Media_" + System.currentTimeMillis();
                    if (mime == null || mime.isEmpty()) mime = "application/octet-stream";
                    String candidate = uniqueDocumentName(folder, name, "copy");
                    DocumentFile target = folder.createFile(mime, candidate);
                    if (target == null) throw new Exception("Could not create destination file: " + candidate);
                    created.add(target.getUri());
                    try (InputStream sourceStream = resolver.openInputStream(sourceUri);
                         OutputStream targetStream = resolver.openOutputStream(target.getUri(), "w")) {
                        if (sourceStream == null || targetStream == null) throw new Exception("Could not open source or destination file.");
                        BufferedInputStream in = new BufferedInputStream(sourceStream, 256 * 1024);
                        BufferedOutputStream out = new BufferedOutputStream(targetStream, 256 * 1024);
                        byte[] buffer = new byte[256 * 1024]; int count;
                        while ((count = in.read(buffer)) != -1) out.write(buffer, 0, count);
                        out.flush();
                    }
                    JSObject item = new JSObject();
                    item.put("sourceUri", sourceUri.toString()); item.put("uri", target.getUri().toString());
                    item.put("name", candidate); item.put("path", "saf:" + treeUriText);
                    resultItems.put(item);
                }
                JSObject response = new JSObject(); response.put("success", true); response.put("items", resultItems);
                getActivity().runOnUiThread(() -> call.resolve(response));
            } catch (Exception e) {
                for (Uri u : created) deleteDocumentUri(u);
                Log.e(TAG, "SAF media copy/move failed", e);
                getActivity().runOnUiThread(() -> call.reject("Operation failed in selected folder: " + e.getMessage(), e));
            }
        });
    }

    private void deleteDocumentUri(Uri uri) {
        try {
            // MediaStore copies must be removed through ContentResolver; SAF copies
            // are document URIs and are removed through DocumentFile.
            if ("media".equals(uri.getAuthority())) {
                getContext().getContentResolver().delete(uri, null, null);
            } else {
                DocumentFile doc = DocumentFile.fromSingleUri(getContext(), uri);
                if (doc != null) doc.delete();
                else getContext().getContentResolver().delete(uri, null, null);
            }
        } catch (Exception e) { Log.e(TAG, "Could not delete temporary copy", e); }
    }

    @PluginMethod
    public void copyMedia(PluginCall call) {
        if (Build.VERSION.SDK_INT < 29) {
            call.unavailable(
                "Copying shared media requires Android 10 or newer."
            );
            return;
        }

        String destination = call.getString("destination");
        JSArray values = call.getArray("uris");

        if (destination == null || destination.trim().isEmpty()) {
            call.reject("A destination folder is required.");
            return;
        }

        if (values == null || values.length() == 0) {
            call.reject("No media items were provided.");
            return;
        }

        destination = destination.trim();
        final boolean safDestination = destination.startsWith("saf:");
        if (!safDestination) {
            destination = destination.replace("\\", "/");
            if (!destination.endsWith("/")) destination += "/";
            if (!isValidMediaPath(destination)) {
                call.reject("Invalid destination folder path.");
                return;
            }
        }
        final String targetPath = destination;
        if (safDestination) {
            copyToSafFolder(call, values, targetPath.substring(4));
            return;
        }

        imageFileExecutor.execute(() -> {
            ContentResolver resolver = getContext().getContentResolver();
            JSArray copiedItems = new JSArray();
            List<Uri> createdUris = new ArrayList<>();

            try {
                for (int i = 0; i < values.length(); i++) {
                    String uriValue = values.getString(i);

                    if (
                        uriValue == null
                        || !uriValue.startsWith("content://")
                    ) {
                        throw new Exception("Invalid source media URI.");
                    }

                    Uri sourceUri = Uri.parse(uriValue);
                    String name;
                    String mimeType;

                    try (
                        Cursor cursor = resolver.query(
                            sourceUri,
                            new String[]{
                                MediaStore.MediaColumns.DISPLAY_NAME,
                                MediaStore.MediaColumns.MIME_TYPE
                            },
                            null,
                            null,
                            null
                        )
                    ) {
                        if (cursor == null || !cursor.moveToFirst()) {
                            throw new Exception(
                                "Could not read source media information."
                            );
                        }

                        name = cursor.getString(0);
                        mimeType = cursor.getString(1);
                    }

                    if (name == null || name.trim().isEmpty()) {
                        name = "Media_" + System.currentTimeMillis();
                    }

                    if (mimeType == null || mimeType.isEmpty()) {
                        mimeType = "application/octet-stream";
                    }

                    Uri targetCollection = mimeType.startsWith("video/")
                        ? MediaStore.Video.Media.EXTERNAL_CONTENT_URI
                        : MediaStore.Images.Media.EXTERNAL_CONTENT_URI;

                    String originalName = name;
                    int copyNumber = 0;

                    while (true) {
                        String candidateName = originalName;

                        if (copyNumber > 0) {
                            int dot = originalName.lastIndexOf('.');

                            if (dot > 0) {
                                candidateName =
                                    originalName.substring(0, dot)
                                    + " (copy"
                                    + (copyNumber == 1
                                        ? ""
                                        : " " + copyNumber)
                                    + ")"
                                    + originalName.substring(dot);
                            } else {
                                candidateName =
                                    originalName
                                    + " (copy"
                                    + (copyNumber == 1
                                        ? ""
                                        : " " + copyNumber)
                                    + ")";
                            }
                        }

                        boolean exists = false;

                        try (
                            Cursor duplicateCursor = resolver.query(
                                targetCollection,
                                new String[]{
                                    MediaStore.MediaColumns._ID
                                },
                                MediaStore.MediaColumns.DISPLAY_NAME
                                    + "=? AND "
                                    + MediaStore.MediaColumns.RELATIVE_PATH
                                    + "=?",
                                new String[]{
                                    candidateName,
                                    targetPath
                                },
                                null
                            )
                        ) {
                            exists = duplicateCursor != null
                                && duplicateCursor.moveToFirst();
                        }

                        if (!exists) {
                            name = candidateName;
                            break;
                        }

                        copyNumber++;
                    }

                    ContentValues valuesToInsert = new ContentValues();
                    valuesToInsert.put(
                        MediaStore.MediaColumns.DISPLAY_NAME,
                        name
                    );
                    valuesToInsert.put(
                        MediaStore.MediaColumns.MIME_TYPE,
                        mimeType
                    );
                    valuesToInsert.put(
                        MediaStore.MediaColumns.RELATIVE_PATH,
                        targetPath
                    );

                    Uri targetUri = resolver.insert(
                        targetCollection,
                        valuesToInsert
                    );

                    if (targetUri == null) {
                        throw new Exception(
                            "Could not create destination file for " + name
                        );
                    }

                    createdUris.add(targetUri);

                    try (
                        InputStream sourceStream =
                            resolver.openInputStream(sourceUri);
                        OutputStream targetStream =
                            resolver.openOutputStream(targetUri, "w")
                    ) {
                        if (sourceStream == null || targetStream == null) {
                            throw new Exception(
                                "Could not open source or destination file."
                            );
                        }
                        BufferedInputStream input = new BufferedInputStream(sourceStream, 256 * 1024);
                        BufferedOutputStream output = new BufferedOutputStream(targetStream, 256 * 1024);
                        byte[] buffer = new byte[256 * 1024];
                        int bytesRead;

                        while ((bytesRead = input.read(buffer)) != -1) {
                            output.write(buffer, 0, bytesRead);
                        }

                        output.flush();
                    }

                    JSObject copied = new JSObject();
                    copied.put("sourceUri", sourceUri.toString());
                    copied.put("uri", targetUri.toString());
                    copied.put("name", name);
                    copied.put("path", targetPath);
                    copiedItems.put(copied);
                }

                JSObject response = new JSObject();
                response.put("success", true);
                response.put("items", copiedItems);

                getActivity().runOnUiThread(
                    () -> call.resolve(response)
                );

            } catch (Exception error) {
                for (Uri createdUri : createdUris) {
                    try {
                        resolver.delete(createdUri, null, null);
                    } catch (Exception cleanupError) {
                        Log.e(
                            TAG,
                            "Could not clean up failed copy",
                            cleanupError
                        );
                    }
                }

                Log.e(TAG, "Media copy failed", error);

                getActivity().runOnUiThread(
                    () -> call.reject(
                        "Media copy failed: " + error.getMessage(),
                        error
                    )
                );
            }
        });
    }

    @PluginMethod
    public void getMedia(PluginCall call) {
        Log.i(TAG, "getMedia called. SDK=" + Build.VERSION.SDK_INT);

        try {
            boolean imagesAllowed;
            boolean videosAllowed;

            if (Build.VERSION.SDK_INT >= 33) {
                imagesAllowed =
                    getContext().checkSelfPermission(
                        Manifest.permission.READ_MEDIA_IMAGES
                    ) == PackageManager.PERMISSION_GRANTED
                    || (
                        Build.VERSION.SDK_INT >= 34
                        && getContext().checkSelfPermission(
                            Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED
                        ) == PackageManager.PERMISSION_GRANTED
                    );

                videosAllowed =
                    getContext().checkSelfPermission(
                        Manifest.permission.READ_MEDIA_VIDEO
                    ) == PackageManager.PERMISSION_GRANTED
                    || (
                        Build.VERSION.SDK_INT >= 34
                        && getContext().checkSelfPermission(
                            Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED
                        ) == PackageManager.PERMISSION_GRANTED
                    );
            } else {
                imagesAllowed = getContext().checkSelfPermission(
                    Manifest.permission.READ_EXTERNAL_STORAGE
                ) == PackageManager.PERMISSION_GRANTED;

                videosAllowed = imagesAllowed;
            }

            Log.i(
                TAG,
                "Starting MediaStore scan. imagesAllowed=" + imagesAllowed
                    + ", videosAllowed=" + videosAllowed
            );

            if (!imagesAllowed && !videosAllowed) {
                call.reject("Media permission has not been granted.");
                return;
            }

            JSArray results = new JSArray();

            if (imagesAllowed) {
                readCollection(
                    MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
                    "image",
                    results
                );
            }

            if (videosAllowed) {
                readCollection(
                    MediaStore.Video.Media.EXTERNAL_CONTENT_URI,
                    "video",
                    results
                );
            }

            JSObject response = new JSObject();
            response.put("items", results);
            response.put("count", results.length());
            response.put("sdkInt", Build.VERSION.SDK_INT);

            Log.i(TAG, "MediaStore scan completed. Items=" + results.length());
            call.resolve(response);
        } catch (Exception error) {
            Log.e(TAG, "getMedia failed", error);
            call.reject(
                "MediaStore scan failed: " + error.getMessage(),
                error
            );
        }
    }


@PluginMethod
public void getImageFile(PluginCall call) {
    String uriValue = call.getString("uri");
    String name = call.getString("name");

    if (uriValue == null || uriValue.trim().isEmpty()) {
        call.reject("An image URI is required.");
        return;
    }

    if (name == null || name.trim().isEmpty()) {
        name = "image.img";
    }

    String extension = ".img";
    int dot = name.lastIndexOf('.');

    if (dot >= 0 && dot < name.length() - 1) {
        String candidate = name.substring(dot)
            .replaceAll("[^A-Za-z0-9.]", "");

        if (candidate.length() > 1 && candidate.length() <= 10) {
            extension = candidate;
        }
    }

    final String imageUri = uriValue;
    final String imageExtension = extension;

    imageFileExecutor.execute(() -> {
        File outputFile = null;

        try {
            File cacheDirectory = new File(
                getContext().getCacheDir(),
                "nemo_image_cache"
            );

            if (!cacheDirectory.exists() && !cacheDirectory.mkdirs()) {
                throw new Exception(
                    "Could not create the image cache directory."
                );
            }

            byte[] hash = MessageDigest.getInstance("SHA-256")
                .digest(imageUri.getBytes(StandardCharsets.UTF_8));

            StringBuilder fileKey = new StringBuilder();

            for (byte value : hash) {
                fileKey.append(
                    String.format(
                        java.util.Locale.US,
                        "%02x",
                        value
                    )
                );
            }

            outputFile = new File(
                cacheDirectory,
                fileKey + imageExtension
            );

            if (!outputFile.exists() || outputFile.length() == 0) {
                try (
                    InputStream source = getContext()
                        .getContentResolver()
                        .openInputStream(Uri.parse(imageUri))
                ) {
                    if (source == null) {
                        throw new Exception(
                            "Android could not open this image."
                        );
                    }

                    try (
                        BufferedInputStream input =
                            new BufferedInputStream(source);

                        BufferedOutputStream output =
                            new BufferedOutputStream(
                                new FileOutputStream(outputFile)
                            )
                    ) {
                        byte[] buffer = new byte[64 * 1024];
                        int bytesRead;

                        while ((bytesRead = input.read(buffer)) != -1) {
                            output.write(buffer, 0, bytesRead);
                        }

                        output.flush();
                    }
                }
            }

            JSObject result = new JSObject();
            result.put("path", Uri.fromFile(outputFile).toString());
            result.put("size", outputFile.length());

            call.resolve(result);

        } catch (Exception error) {
            if (outputFile != null && outputFile.exists()) {
                outputFile.delete();
            }

            Log.e(TAG, "Could not prepare image for viewing", error);

            call.reject(
                "Could not prepare image for viewing: "
                    + error.getMessage(),
                error
            );
        }
    });
}


 @PluginMethod
    public void getVideoFile(PluginCall call) {
        String uriValue = call.getString("uri");
        String name = call.getString("name");
        if (name == null || name.trim().isEmpty()) {
            name = "video";
        }

        if (uriValue == null || uriValue.trim().isEmpty()) {
            call.reject("A video URI is required.");
            return;
        }

        File cacheDirectory = new File(getContext().getCacheDir(), "nemo_video_cache");
        if (!cacheDirectory.exists() && !cacheDirectory.mkdirs()) {
            call.reject("Could not create the video cache directory.");
            return;
        }

        String extension = ".mp4";
        if (name != null) {
            int dot = name.lastIndexOf('.');
            if (dot >= 0 && dot < name.length() - 1) {
                String candidate = name.substring(dot).replaceAll("[^A-Za-z0-9.]", "");
                if (candidate.length() <= 10 && candidate.length() > 1) {
                    extension = candidate;
                }
            }
        }

        File outputFile;
        try {
            byte[] hash = MessageDigest.getInstance("SHA-256")
                .digest(uriValue.getBytes(StandardCharsets.UTF_8));
            StringBuilder fileKey = new StringBuilder();
            for (byte value : hash) {
                fileKey.append(String.format(java.util.Locale.US, "%02x", value));
            }
            outputFile = new File(cacheDirectory, fileKey + extension);
        } catch (Exception error) {
            call.reject("Could not prepare the video cache filename.", error);
            return;
        }

        long expiry = System.currentTimeMillis() - (7L * 24L * 60L * 60L * 1000L);
        File[] cachedFiles = cacheDirectory.listFiles();
        if (cachedFiles != null) {
            for (File cachedFile : cachedFiles) {
                if (!cachedFile.equals(outputFile) && cachedFile.lastModified() < expiry) {
                    cachedFile.delete();
                }
            }
        }

        if (outputFile.exists() && outputFile.length() > 0) {
            JSObject result = new JSObject();
            result.put("path", Uri.fromFile(outputFile).toString());
            result.put("size", outputFile.length());
            call.resolve(result);
            return;
        }

        try (
            InputStream source = getContext().getContentResolver()
                .openInputStream(Uri.parse(uriValue));
            BufferedInputStream input = source == null
                ? null
                : new BufferedInputStream(source);
            BufferedOutputStream output = new BufferedOutputStream(
                new FileOutputStream(outputFile)
            )
        ) {
            if (input == null) {
                throw new Exception("Android could not open this video.");
            }

            byte[] buffer = new byte[64 * 1024];
            int bytesRead;
            while ((bytesRead = input.read(buffer)) != -1) {
                output.write(buffer, 0, bytesRead);
            }
            output.flush();

            JSObject result = new JSObject();
            result.put("path", Uri.fromFile(outputFile).toString());
            result.put("size", outputFile.length());
            call.resolve(result);
        } catch (Exception error) {
            if (outputFile.exists()) {
                outputFile.delete();
            }
            Log.e(TAG, "Could not prepare video for playback", error);
            call.reject(
                "Could not prepare video for playback: " + error.getMessage(),
                error
            );
        }
    }

    @PluginMethod
    public void getThumbnail(PluginCall call) {
        String uriValue = call.getString("uri");
        String kind = call.getString("kind");

        if (uriValue == null || uriValue.trim().isEmpty()) {
            call.reject("A media URI is required.");
            return;
        }

        Bitmap bitmap = null;
        MediaMetadataRetriever retriever = null;

        try {
            Uri uri = Uri.parse(uriValue);
            ContentResolver resolver = getContext().getContentResolver();

            if (Build.VERSION.SDK_INT >= 29) {
                bitmap = resolver.loadThumbnail(
                    uri,
                    new Size(480, 480),
                    null
                );
            } else if ("video".equals(kind)) {
                retriever = new MediaMetadataRetriever();
                retriever.setDataSource(getContext(), uri);
                bitmap = retriever.getFrameAtTime(
                    0,
                    MediaMetadataRetriever.OPTION_CLOSEST_SYNC
                );
            } else {
                BitmapFactory.Options bounds = new BitmapFactory.Options();
                bounds.inJustDecodeBounds = true;

                try (InputStream stream = resolver.openInputStream(uri)) {
                    if (stream == null) {
                        throw new Exception("Could not open media URI.");
                    }
                    BitmapFactory.decodeStream(stream, null, bounds);
                }

                BitmapFactory.Options options = new BitmapFactory.Options();
                options.inSampleSize = 1;

                while (
                    bounds.outWidth / options.inSampleSize > 480
                    || bounds.outHeight / options.inSampleSize > 480
                ) {
                    options.inSampleSize *= 2;
                }

                try (InputStream stream = resolver.openInputStream(uri)) {
                    if (stream == null) {
                        throw new Exception("Could not reopen media URI.");
                    }
                    bitmap = BitmapFactory.decodeStream(
                        stream,
                        null,
                        options
                    );
                }
            }

            if (bitmap == null) {
                call.reject("Could not generate a thumbnail for this media.");
                return;
            }

            ByteArrayOutputStream output = new ByteArrayOutputStream();
            bitmap.compress(Bitmap.CompressFormat.JPEG, 78, output);

            JSObject result = new JSObject();
            result.put(
                "dataUrl",
                "data:image/jpeg;base64,"
                    + Base64.encodeToString(output.toByteArray(), Base64.NO_WRAP)
            );
            result.put("width", bitmap.getWidth());
            result.put("height", bitmap.getHeight());

            call.resolve(result);
        } catch (Exception error) {
            Log.e(TAG, "Thumbnail generation failed", error);
            call.reject(
                "Thumbnail generation failed: " + error.getMessage(),
                error
            );
        } finally {
            if (bitmap != null && !bitmap.isRecycled()) {
                bitmap.recycle();
            }

            if (retriever != null) {
                try {
                    retriever.release();
                } catch (Exception error) {
                    Log.w(TAG, "Could not release video retriever", error);
                }
            }
        }
    }


    private void readCollection(
        Uri collection,
        String kind,
        JSArray results
    ) throws Exception {
        ContentResolver resolver = getContext().getContentResolver();

        String[] projection = {
            MediaStore.MediaColumns._ID,
            MediaStore.MediaColumns.DISPLAY_NAME,
            MediaStore.MediaColumns.MIME_TYPE,
            MediaStore.MediaColumns.SIZE,
            MediaStore.MediaColumns.DATE_ADDED,
            MediaStore.MediaColumns.DATE_MODIFIED,
            MediaStore.MediaColumns.RELATIVE_PATH
        };

        String sortOrder = MediaStore.MediaColumns.DATE_ADDED + " DESC";

        Log.i(TAG, "Querying " + kind + " collection: " + collection);

        try (
            Cursor cursor = resolver.query(
                collection,
                projection,
                null,
                null,
                sortOrder
            )
        ) {
            if (cursor == null) {
                Log.w(TAG, "MediaStore returned a null cursor for " + kind);
                return;
            }

            int idIndex = cursor.getColumnIndexOrThrow(
                MediaStore.MediaColumns._ID
            );
            int nameIndex = cursor.getColumnIndexOrThrow(
                MediaStore.MediaColumns.DISPLAY_NAME
            );
            int mimeIndex = cursor.getColumnIndexOrThrow(
                MediaStore.MediaColumns.MIME_TYPE
            );
            int sizeIndex = cursor.getColumnIndexOrThrow(
                MediaStore.MediaColumns.SIZE
            );
            int addedIndex = cursor.getColumnIndexOrThrow(
                MediaStore.MediaColumns.DATE_ADDED
            );
            int modifiedIndex = cursor.getColumnIndexOrThrow(
                MediaStore.MediaColumns.DATE_MODIFIED
            );
            int pathIndex = cursor.getColumnIndex(
                MediaStore.MediaColumns.RELATIVE_PATH
            );

            int before = results.length();

            while (cursor.moveToNext()) {
                long id = cursor.getLong(idIndex);
                Uri itemUri = ContentUris.withAppendedId(collection, id);

                String mimeType = cursor.getString(mimeIndex);
                String name = cursor.getString(nameIndex);
                String path = pathIndex >= 0
                    ? cursor.getString(pathIndex)
                    : "";

                JSObject item = new JSObject();
                item.put("id", itemUri.toString());
                item.put("uri", itemUri.toString());
                item.put("name", name == null ? "" : name);
                item.put(
                    "type",
                    mimeType == null ? kind : mimeType
                );
                item.put("kind", kind);
                item.put("size", cursor.getLong(sizeIndex));
                item.put(
                    "createdAt",
                    cursor.getLong(addedIndex) * 1000L
                );
                item.put(
                    "modifiedAt",
                    cursor.getLong(modifiedIndex) * 1000L
                );
                item.put("path", path == null ? "" : path);

                results.put(item);
            }

            Log.i(
                TAG,
                "Finished " + kind + " query. Returned="
                    + (results.length() - before)
            );
        } catch (Exception error) {
            Log.e(TAG, "MediaStore query failed for " + kind, error);
            throw error;
        }
    }
}