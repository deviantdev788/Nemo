package com.nemo.app;

import android.Manifest;
import android.content.ContentResolver;
import android.content.ContentUris;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.provider.MediaStore;
import android.util.Log;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.media.MediaMetadataRetriever;
import android.util.Base64;
import android.util.Size;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;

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

    private static final String TAG = "NemoGallery";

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