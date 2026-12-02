package com.saltandpepperr.butil;

import android.Manifest;
import android.annotation.SuppressLint;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothClass;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothSocket;
import android.os.Build;
import android.util.Base64;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.io.IOException;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Direct Bluetooth (classic SPP / RFCOMM) ESC/POS printing, no RawBT needed.
 * JS: Capacitor.registerPlugin('BtPrinter')
 *   listPrinters()                  -> { printers: [{name,address,likelyPrinter}], bluetooth: bool }
 *   print({ data: base64, address? }) -> { name, address }   (address empty = auto-detect)
 *   disconnect()
 * Error codes: NO_BT, BT_OFF, NO_PERMISSION, NO_PRINTER, CONNECT_FAILED, WRITE_FAILED
 */
@CapacitorPlugin(
    name = "BtPrinter",
    permissions = { @Permission(alias = "bt", strings = { Manifest.permission.BLUETOOTH_CONNECT }) }
)
public class BtPrinterPlugin extends Plugin {

    private static final UUID SPP = UUID.fromString("00001101-0000-1000-8000-00805F9B34FB");
    private static final String[] NAME_HINTS = {
        "printer", "print", "rpp", "mtp", "mpt", "thermal", "goojprt", "gprinter", "zjiang", "zj-",
        "xprinter", "xp-", "hprt", "hm-", "pos", "inner", "epson", "tm-", "star", "sp-", "bt-", "pt-", "rongta", "munbyn", "netum", "milestone"
    };

    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private BluetoothSocket socket;
    private String socketAddr = "";

    /* ---------------- permissions (only needed on Android 12+) ---------------- */

    private boolean needsPermission() {
        return Build.VERSION.SDK_INT >= 31 && getPermissionState("bt") != PermissionState.GRANTED;
    }

    @PermissionCallback
    private void permDone(PluginCall call) {
        if (needsPermission()) { call.reject("Bluetooth permission was not allowed", "NO_PERMISSION"); return; }
        dispatch(call);
    }

    private void dispatch(PluginCall call) {
        if ("listPrinters".equals(call.getMethodName())) doList(call); else doPrint(call);
    }

    private boolean gate(PluginCall call) {
        if (needsPermission()) { requestPermissionForAlias("bt", call, "permDone"); return false; }
        return true;
    }

    /* ---------------- plugin methods ---------------- */

    @PluginMethod
    public void listPrinters(PluginCall call) { if (gate(call)) doList(call); }

    @PluginMethod
    public void print(PluginCall call) { if (gate(call)) doPrint(call); }

    @PluginMethod
    public void disconnect(PluginCall call) {
        io.execute(() -> { closeQuiet(); call.resolve(); });
    }

    /* ---------------- implementation ---------------- */

    @SuppressLint("MissingPermission")
    private void doList(PluginCall call) {
        BluetoothAdapter ad = BluetoothAdapter.getDefaultAdapter();
        JSObject res = new JSObject();
        if (ad == null) { call.reject("This device has no Bluetooth", "NO_BT"); return; }
        res.put("bluetooth", ad.isEnabled());
        JSArray arr = new JSArray();
        if (ad.isEnabled()) {
            for (BluetoothDevice d : ad.getBondedDevices()) {
                JSObject o = new JSObject();
                o.put("name", d.getName() == null ? d.getAddress() : d.getName());
                o.put("address", d.getAddress());
                o.put("likelyPrinter", score(d) > 0);
                arr.put(o);
            }
        }
        res.put("printers", arr);
        call.resolve(res);
    }

    private void doPrint(PluginCall call) {
        final String b64 = call.getString("data", "");
        final String wanted = call.getString("address", "");
        if (b64 == null || b64.isEmpty()) { call.reject("Nothing to print", "WRITE_FAILED"); return; }
        io.execute(() -> {
            try {
                BluetoothAdapter ad = BluetoothAdapter.getDefaultAdapter();
                if (ad == null) { call.reject("This device has no Bluetooth", "NO_BT"); return; }
                if (!ad.isEnabled()) { call.reject("Bluetooth is turned off. Turn it on and try again.", "BT_OFF"); return; }
                byte[] data = Base64.decode(b64, Base64.DEFAULT);
                BluetoothDevice dev = pickDevice(ad, wanted);
                if (dev == null) { call.reject("No paired printer found. Pair your printer in Android Bluetooth settings first.", "NO_PRINTER"); return; }
                writeWithRetry(ad, dev, data);
                JSObject res = new JSObject();
                res.put("name", nameOf(dev));
                res.put("address", dev.getAddress());
                call.resolve(res);
            } catch (ConnectException e) {
                call.reject("Could not connect to the printer. Make sure it is on and in range.", "CONNECT_FAILED");
            } catch (Exception e) {
                call.reject("Printing failed: " + e.getMessage(), "WRITE_FAILED");
            }
        });
    }

    private static class ConnectException extends Exception {
        ConnectException(String m) { super(m); }
    }

    @SuppressLint("MissingPermission")
    private static String nameOf(BluetoothDevice d) {
        String n = d.getName();
        return n == null ? d.getAddress() : n;
    }

    /** Remembered/selected printer first; otherwise the best-scoring paired device. */
    @SuppressLint("MissingPermission")
    private BluetoothDevice pickDevice(BluetoothAdapter ad, String wanted) {
        Set<BluetoothDevice> bonded = ad.getBondedDevices();
        if (bonded == null || bonded.isEmpty()) return null;
        if (wanted != null && !wanted.isEmpty()) {
            for (BluetoothDevice d : bonded) if (wanted.equalsIgnoreCase(d.getAddress())) return d;
            // selected printer was un-paired: fall through to auto-detect
        }
        if (socket != null && !socketAddr.isEmpty()) {
            for (BluetoothDevice d : bonded) if (socketAddr.equalsIgnoreCase(d.getAddress()) && score(d) > 0) return d;
        }
        BluetoothDevice best = null; int bestScore = 0;
        for (BluetoothDevice d : bonded) { int s = score(d); if (s > bestScore) { bestScore = s; best = d; } }
        if (best != null) return best;
        // No obvious printer: accept a single paired device that is not audio/phone/computer/wearable.
        List<BluetoothDevice> rest = new ArrayList<>();
        for (BluetoothDevice d : bonded) {
            BluetoothClass c = d.getBluetoothClass();
            int major = c == null ? 0 : c.getMajorDeviceClass();
            if (major == BluetoothClass.Device.Major.AUDIO_VIDEO || major == BluetoothClass.Device.Major.PHONE
                || major == BluetoothClass.Device.Major.COMPUTER || major == BluetoothClass.Device.Major.WEARABLE
                || major == BluetoothClass.Device.Major.HEALTH || major == BluetoothClass.Device.Major.PERIPHERAL) continue;
            rest.add(d);
        }
        return rest.size() == 1 ? rest.get(0) : null;
    }

    @SuppressLint("MissingPermission")
    private static int score(BluetoothDevice d) {
        int s = 0;
        BluetoothClass c = d.getBluetoothClass();
        if (c != null) {
            if (c.getDeviceClass() == 0x0680) s += 100;                                   // Imaging / Printer
            else if (c.getMajorDeviceClass() == BluetoothClass.Device.Major.IMAGING) s += 50;
        }
        String n = d.getName();
        if (n != null) {
            String l = n.toLowerCase(Locale.ROOT);
            for (String h : NAME_HINTS) if (l.contains(h)) { s += 40; break; }
        }
        return s;
    }

    private void writeWithRetry(BluetoothAdapter ad, BluetoothDevice dev, byte[] data) throws Exception {
        try {
            writeAll(connect(ad, dev), data);
        } catch (IOException stale) {            // connection went stale (printer slept / moved): reconnect once
            closeQuiet();
            writeAll(connect(ad, dev), data);
        }
    }

    private void writeAll(BluetoothSocket s, byte[] data) throws IOException {
        OutputStream out = s.getOutputStream();
        final int chunk = 512;
        for (int i = 0; i < data.length; i += chunk) {
            out.write(data, i, Math.min(chunk, data.length - i));
            out.flush();
            try { Thread.sleep(20); } catch (InterruptedException ignored) { Thread.currentThread().interrupt(); }
        }
        out.flush();
        try { Thread.sleep(150); } catch (InterruptedException ignored) { Thread.currentThread().interrupt(); }
    }

    @SuppressLint("MissingPermission")
    private synchronized BluetoothSocket connect(BluetoothAdapter ad, BluetoothDevice dev) throws ConnectException {
        if (socket != null && socket.isConnected() && socketAddr.equalsIgnoreCase(dev.getAddress())) return socket;
        closeQuiet();
        try { ad.cancelDiscovery(); } catch (SecurityException ignored) { }
        for (int mode = 0; mode < 3; mode++) {
            BluetoothSocket s = null;
            try {
                if (mode == 0) s = dev.createRfcommSocketToServiceRecord(SPP);
                else if (mode == 1) s = dev.createInsecureRfcommSocketToServiceRecord(SPP);
                else s = (BluetoothSocket) dev.getClass().getMethod("createRfcommSocket", int.class).invoke(dev, 1);
                s.connect();
                socket = s; socketAddr = dev.getAddress();
                return s;
            } catch (Exception e) {
                if (s != null) try { s.close(); } catch (IOException ignored) { }
            }
        }
        throw new ConnectException("connect failed");
    }

    private synchronized void closeQuiet() {
        if (socket != null) try { socket.close(); } catch (IOException ignored) { }
        socket = null; socketAddr = "";
    }

    @Override
    protected void handleOnDestroy() { closeQuiet(); io.shutdownNow(); }
}
