package com.dovlmn.snip;

import android.Manifest;
import android.content.ContentResolver;
import android.content.ContentUris;
import android.content.Context;
import android.content.Intent;
import android.util.Base64;
import androidx.core.content.FileProvider;
import java.util.ArrayList;
import org.json.JSONObject;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.provider.MediaStore;
import android.provider.OpenableColumns;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;

/**
 * Lists the phone's voice recordings and hands a chosen (or shared) recording to the web side.
 * Everything stays on the device: files are copied into the app's private cache only.
 */
@CapacitorPlugin(
    name = "Recordings",
    permissions = {
        @Permission(alias = "audio13", strings = { "android.permission.READ_MEDIA_AUDIO" }),
        @Permission(alias = "storage", strings = { Manifest.permission.READ_EXTERNAL_STORAGE })
    }
)
public class RecordingsPlugin extends Plugin {

    private static RecordingsPlugin instance;
    private static JSObject pending; // a recording shared/opened from another app

    @Override
    public void load() { instance = this; }

    private String permAlias() { return Build.VERSION.SDK_INT >= 33 ? "audio13" : "storage"; }

    @PluginMethod
    public void list(PluginCall call) {
        if (getPermissionState(permAlias()) != PermissionState.GRANTED) {
            requestPermissionForAlias(permAlias(), call, "permCallback");
            return;
        }
        doList(call);
    }

    @PermissionCallback
    private void permCallback(PluginCall call) {
        if (getPermissionState(permAlias()) == PermissionState.GRANTED) doList(call);
        else call.reject("denied");
    }

    private void doList(PluginCall call) {
        boolean all = call.getBoolean("all", false);
        new Thread(() -> {
            JSArray items = new JSArray();
            ContentResolver cr = getContext().getContentResolver();
            Uri base = MediaStore.Audio.Media.EXTERNAL_CONTENT_URI;
            boolean q = Build.VERSION.SDK_INT >= 29;
            String pathCol = q ? MediaStore.MediaColumns.RELATIVE_PATH : MediaStore.MediaColumns.DATA;
            String[] proj = { MediaStore.MediaColumns._ID, MediaStore.MediaColumns.DISPLAY_NAME, MediaStore.MediaColumns.DATE_MODIFIED,
                MediaStore.MediaColumns.SIZE, MediaStore.Audio.Media.DURATION, pathCol };
            String sel = all ? null : pathCol + " LIKE ?";
            String[] args = all ? null : new String[] { "%Recordings%" };
            try (Cursor c = cr.query(base, proj, sel, args, MediaStore.MediaColumns.DATE_MODIFIED + " DESC")) {
                int n = 0;
                while (c != null && c.moveToNext() && n < 500) {
                    JSObject o = new JSObject();
                    o.put("id", c.getLong(0));
                    o.put("name", c.getString(1));
                    o.put("date", c.getLong(2) * 1000L);
                    o.put("size", c.getLong(3));
                    o.put("duration", c.getLong(4) / 1000.0);
                    String p = c.getString(5);
                    o.put("folder", p == null ? "" : p);
                    items.put(o); n++;
                }
            } catch (Exception e) {
                call.reject("list failed: " + e.getMessage());
                return;
            }
            JSObject ret = new JSObject();
            ret.put("items", items);
            call.resolve(ret);
        }).start();
    }

    @PluginMethod
    public void open(PluginCall call) {
        Long id = call.getLong("id");
        String name = call.getString("name", "recording.m4a");
        if (id == null) { call.reject("no id"); return; }
        Uri uri = ContentUris.withAppendedId(MediaStore.Audio.Media.EXTERNAL_CONTENT_URI, id);
        new Thread(() -> {
            try { call.resolve(copyToCache(getContext(), uri, name)); }
            catch (Exception e) { call.reject("open failed: " + e.getMessage()); }
        }).start();
    }

    /** Write one exported clip into the private cache (base64 in), so it can be shared. */
    @PluginMethod
    public void putClip(PluginCall call) {
        String name = call.getString("name", "clip.m4a"), data = call.getString("data", "");
        boolean first = call.getBoolean("first", false);
        try {
            File dir = new File(getContext().getCacheDir(), "export");
            if (first && dir.exists()) { File[] old = dir.listFiles(); if (old != null) for (File f : old) f.delete(); }
            dir.mkdirs();
            File out = new File(dir, name.replaceAll("[\\\\/:*?\"<>|]", "_"));
            try (OutputStream os = new FileOutputStream(out)) { os.write(Base64.decode(data, Base64.DEFAULT)); }
            JSObject r = new JSObject(); r.put("path", out.getAbsolutePath()); call.resolve(r);
        } catch (Exception e) { call.reject("write failed: " + e.getMessage()); }
    }

    /** Open Android's share sheet (Drive, WhatsApp…) with the clips written by putClip. */
    @PluginMethod
    public void shareClips(PluginCall call) {
        try {
            ArrayList<Uri> uris = new ArrayList<>();
            com.getcapacitor.JSArray paths = call.getArray("paths");
            for (int i = 0; i < paths.length(); i++) {
                File f = new File(paths.getString(i));
                uris.add(FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", f));
            }
            String mime = call.getString("mime", "audio/*");
            Intent send;
            if (uris.size() == 1) { send = new Intent(Intent.ACTION_SEND); send.putExtra(Intent.EXTRA_STREAM, uris.get(0)); }
            else { send = new Intent(Intent.ACTION_SEND_MULTIPLE); send.putParcelableArrayListExtra(Intent.EXTRA_STREAM, uris); }
            send.setType(mime);
            send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            Intent chooser = Intent.createChooser(send, call.getString("title", "שליחת קטעים"));
            chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(chooser);
            call.resolve();
        } catch (Exception e) { call.reject("share failed: " + e.getMessage()); }
    }

    @PluginMethod
    public void takePending(PluginCall call) {
        JSObject r = pending == null ? new JSObject() : pending;
        pending = null;
        call.resolve(r);
    }

    /** Called by MainActivity when another app shares or opens an audio file with סניפ. */
    static void receive(Context ctx, Uri uri) {
        new Thread(() -> {
            try {
                JSObject r = copyToCache(ctx, uri, displayName(ctx, uri));
                if (instance != null && instance.hasListeners("shared")) instance.notifyListeners("shared", r);
                else pending = r;
            } catch (Exception ignored) { }
        }).start();
    }

    private static String displayName(Context ctx, Uri uri) {
        try (Cursor c = ctx.getContentResolver().query(uri, new String[] { OpenableColumns.DISPLAY_NAME }, null, null, null)) {
            if (c != null && c.moveToFirst() && c.getString(0) != null) return c.getString(0);
        } catch (Exception ignored) { }
        String last = uri.getLastPathSegment();
        return last != null && last.contains(".") ? last : "הקלטה.m4a";
    }

    private static JSObject copyToCache(Context ctx, Uri uri, String name) throws Exception {
        File dir = new File(ctx.getCacheDir(), "open");
        if (dir.exists()) { File[] old = dir.listFiles(); if (old != null) for (File f : old) f.delete(); }
        dir.mkdirs();
        String safe = name.replaceAll("[\\\\/:*?\"<>|]", "_");
        File out = new File(dir, safe);
        try (InputStream in = ctx.getContentResolver().openInputStream(uri); OutputStream os = new FileOutputStream(out)) {
            byte[] buf = new byte[1 << 16]; int r;
            while ((r = in.read(buf)) > 0) os.write(buf, 0, r);
        }
        JSObject o = new JSObject();
        o.put("path", out.getAbsolutePath());
        o.put("name", name);
        return o;
    }
}
