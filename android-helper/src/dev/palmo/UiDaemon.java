package dev.palmo;

import android.accessibilityservice.AccessibilityServiceInfo;
import android.app.UiAutomation;
import android.graphics.Point;
import android.graphics.Rect;
import android.view.Display;
import android.os.Build;
import android.os.HandlerThread;
import android.os.Looper;
import android.os.SystemClock;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;

import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * Minimal resident UiAutomation daemon for Palmo.
 *
 * Runs without APK installation or root via:
 *   CLASSPATH=/data/local/tmp/palmo-ui-daemon.dex app_process / dev.palmo.UiDaemon
 *
 * Protocol: newline-delimited JSON (NDJSON) over stdin/stdout.
 * Commands:
 *   {"op":"ping","id":1}
 *   {"op":"window","id":2}
 *   {"op":"tree","id":3,"includeInvisible":false,"maxNodes":200}
 *   {"op":"wait_settle","id":4,"timeoutMs":2500,"quietMs":180,"expectedPackage":"com.example.app"}
 *   {"op":"quit","id":5}
 *
 * Compatible with Android 11–17 (SDK 30–37). Uses runtime reflection for
 * UiAutomation connection and clearCache() so signature differences across
 * API levels never trigger NoSuchMethodException.
 *
 * Exits cleanly on stdin EOF or "quit" command to avoid leaving zombie processes.
 */
public final class UiDaemon {
    private static final int PROTOCOL_VERSION = 3;
    private static final Pattern CAMEL_BOUNDARY = Pattern.compile("([a-z0-9])([A-Z])");
    private static final Pattern LOADING = Pattern.compile(
            "(?:^|[^a-z0-9])(?:progress[_-]?indicator|circular[_-]?progress|indeterminate|spinner|skeleton|shimmer|loading|loader)(?:$|[^a-z0-9])", Pattern.CASE_INSENSITIVE);
    private static final Pattern EXCLUDED = Pattern.compile("^(?:spinner|swiperefresh(?:layout)?)$|seekbar|slider", Pattern.CASE_INSENSITIVE);
    private static final Pattern PROGRESS_BAR = Pattern.compile("(?:^|[^a-z0-9])progress[_-]?bar(?:$|[^a-z0-9])", Pattern.CASE_INSENSITIVE);
    private static final Pattern NUMERIC_PROGRESS = Pattern.compile("[0-9]+(?:[.,][0-9]+)?%?|[0-9:]+");
    private static final int DEFAULT_MAX_DEPTH = 64;
    private static final int DEFAULT_MAX_TRAVERSE_NODES = 4096;
    private static final int DEFAULT_WAIT_SETTLE_TIMEOUT_MS = 2500;
    private static final int MAX_WAIT_SETTLE_TIMEOUT_MS = 10000;
    private static final int DEFAULT_WAIT_SETTLE_QUIET_MS = 180;
    private static final int MIN_WAIT_SETTLE_QUIET_MS = 50;
    private static final int MAX_WAIT_SETTLE_QUIET_MS = 1000;
    private static final int FALLBACK_FLAG_DONT_SUPPRESS_ACCESSIBILITY = 1;
    private static final String SYSTEM_UI_PACKAGE = "com.android.systemui";

    private final HandlerThread handlerThread;
    private final Object uiAutomation;
    private final Set<Integer> confirmedSystemBarWindowIds = new HashSet<>();
    private final Method disconnectMethod;
    private final Method getRootMethod;
    private final Method getWindowsMethod;
    private final Method getServiceInfoMethod;
    private final Method setServiceInfoMethod;
    private final Method setEventListenerMethod;
    private final Method clearCacheMethod;
    private final Object clearCacheTarget;
    private final String clearCacheMode;
    private final Object eventLock = new Object();
    private long lastEventElapsedMs;
    private long lastAppEventElapsedMs;
    private long allEventSeq;
    private long appEventSeq;
    private String lastEventPackage = "";
    private boolean eventListenerRegistered;
    private volatile boolean disconnected;

    private UiDaemon() throws Exception {
        if (Looper.getMainLooper() == null) {
            Looper.prepareMainLooper();
        }
        this.handlerThread = new HandlerThread("palmo-ui-daemon");
        this.handlerThread.start();
        Looper looper = this.handlerThread.getLooper();
        if (looper == null) {
            throw new IllegalStateException("Failed to initialize HandlerThread looper.");
        }

        Class<?> connectionClass = Class.forName("android.app.UiAutomationConnection");
        Constructor<?> connectionCtor = connectionClass.getDeclaredConstructor();
        connectionCtor.setAccessible(true);
        Object connection = connectionCtor.newInstance();

        Class<?> uiAutoClass = Class.forName("android.app.UiAutomation");
        this.uiAutomation = instantiateUiAutomation(uiAutoClass, looper, connection);

        int flags = resolveDontSuppressFlags(uiAutoClass);
        connectUiAutomation(uiAutoClass, this.uiAutomation, flags);

        this.disconnectMethod = findZeroArgMethod(uiAutoClass, "disconnect");
        this.getRootMethod = findZeroArgMethod(uiAutoClass, "getRootInActiveWindow");
        this.getWindowsMethod = findZeroArgMethod(uiAutoClass, "getWindows");
        this.getServiceInfoMethod = findZeroArgMethod(uiAutoClass, "getServiceInfo");
        this.setServiceInfoMethod = findSingleArgMethod(
                uiAutoClass,
                "setServiceInfo",
                AccessibilityServiceInfo.class
        );
        this.setEventListenerMethod = findSingleArgMethod(
                uiAutoClass,
                "setOnAccessibilityEventListener",
                UiAutomation.OnAccessibilityEventListener.class
        );

        configureServiceInfo();
        registerEventListener();

        ClearCacheHandle cacheHandle = discoverClearCache(uiAutoClass, this.uiAutomation);
        this.clearCacheMethod = cacheHandle.method;
        this.clearCacheTarget = cacheHandle.target;
        this.clearCacheMode = cacheHandle.mode;
    }

    private static Object instantiateUiAutomation(
            Class<?> uiAutoClass,
            Looper looper,
            Object connection
    ) throws Exception {
        for (Constructor<?> ctor : uiAutoClass.getDeclaredConstructors()) {
            Class<?>[] params = ctor.getParameterTypes();
            if (params.length == 2
                    && params[0].isAssignableFrom(looper.getClass())
                    && params[1].isAssignableFrom(connection.getClass())) {
                ctor.setAccessible(true);
                return ctor.newInstance(looper, connection);
            }
        }
        throw new NoSuchMethodException("No compatible UiAutomation(Looper, IUiAutomationConnection) constructor found.");
    }

    private static int resolveDontSuppressFlags(Class<?> uiAutoClass) {
        try {
            Field field = uiAutoClass.getField("FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES");
            return field.getInt(null);
        } catch (Throwable ignored) {
            return FALLBACK_FLAG_DONT_SUPPRESS_ACCESSIBILITY;
        }
    }

    private static void connectUiAutomation(
            Class<?> uiAutoClass,
            Object uiAutomation,
            int flags
    ) throws Exception {
        try {
            Method connectWithFlags = uiAutoClass.getMethod("connect", int.class);
            connectWithFlags.invoke(uiAutomation, flags);
            return;
        } catch (NoSuchMethodException ignored) {
            // Older/OEM variant without flags overload.
        }
        Method connectNoArg = uiAutoClass.getMethod("connect");
        connectNoArg.invoke(uiAutomation);
    }

    private static Method findZeroArgMethod(Class<?> type, String name) {
        try {
            return type.getMethod(name);
        } catch (NoSuchMethodException | SecurityException ignored) {
            return null;
        }
    }

    private static Method findSingleArgMethod(Class<?> type, String name, Class<?> paramType) {
        try {
            return type.getMethod(name, paramType);
        } catch (NoSuchMethodException ignored) {
            return null;
        }
    }

    private static final class ClearCacheHandle {
        final Method method;
        final Object target;
        final String mode;

        ClearCacheHandle(Method method, Object target, String mode) {
            this.method = method;
            this.target = target;
            this.mode = mode;
        }
    }

    private static ClearCacheHandle discoverClearCache(Class<?> uiAutoClass, Object uiAutomation) {
        Method direct = findZeroArgMethod(uiAutoClass, "clearCache");
        if (direct != null) {
            return new ClearCacheHandle(direct, uiAutomation, "uiAutomation.clearCache");
        }

        // Fallback for Android 11/12/OEM signatures where clearCache lives on
        // AccessibilityInteractionClient.
        try {
            Class<?> clientClass = Class.forName("android.view.accessibility.AccessibilityInteractionClient");
            Method getInstance = findZeroArgMethod(clientClass, "getInstance");
            if (getInstance != null) {
                Object client = getInstance.invoke(null);
                if (client != null) {
                    Method clientClear = findZeroArgMethod(clientClass, "clearCache");
                    if (clientClear != null) {
                        return new ClearCacheHandle(clientClear, client, "interactionClient.clearCache");
                    }
                }
            }
        } catch (Throwable ignored) {
            // Optional compatibility probe.
        }

        return new ClearCacheHandle(null, null, "none");
    }

    private void configureServiceInfo() {
        if (this.getServiceInfoMethod == null || this.setServiceInfoMethod == null) {
            return;
        }
        try {
            Object raw = this.getServiceInfoMethod.invoke(this.uiAutomation);
            if (!(raw instanceof AccessibilityServiceInfo)) {
                return;
            }
            AccessibilityServiceInfo info = (AccessibilityServiceInfo) raw;
            info.flags |= AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS
                    | AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS;
            info.eventTypes |= AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED
                    | AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED;
            this.setServiceInfoMethod.invoke(this.uiAutomation, info);
        } catch (Throwable ignored) {
            // Non-fatal; default UiAutomation service info remains active.
        }
    }

    private void registerEventListener() {
        if (this.setEventListenerMethod == null) {
            return;
        }
        try {
            UiAutomation.OnAccessibilityEventListener listener = this::onAccessibilityEvent;
            this.setEventListenerMethod.invoke(this.uiAutomation, listener);
            this.eventListenerRegistered = true;
        } catch (Throwable ignored) {
            this.eventListenerRegistered = false;
        }
    }

    private void onAccessibilityEvent(AccessibilityEvent event) {
        if (event == null) {
            return;
        }
        int eventType = event.getEventType();
        if (eventType != AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED
                && eventType != AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED) {
            return;
        }
        long now = SystemClock.elapsedRealtime();
        CharSequence pkgCs = event.getPackageName();
        String pkg = pkgCs != null ? pkgCs.toString() : "";
        boolean isSystemUiContent = eventType == AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED
                && SYSTEM_UI_PACKAGE.equals(pkg);
        synchronized (this.eventLock) {
            this.lastEventElapsedMs = now;
            this.allEventSeq += 1L;
            if (!isSystemUiContent) {
                this.lastAppEventElapsedMs = now;
                this.appEventSeq += 1L;
            }
            if (!pkg.isEmpty() && eventType == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) {
                this.lastEventPackage = pkg;
            } else if (!pkg.isEmpty() && this.lastEventPackage.isEmpty()) {
                this.lastEventPackage = pkg;
            }
            this.eventLock.notifyAll();
        }
    }

    private String getActiveRootPackage() {
        AccessibilityNodeInfo root = getActiveRoot();
        try {
            if (root != null && root.getPackageName() != null) {
                return root.getPackageName().toString();
            }
        } finally {
            recycleNode(root);
        }
        return "";
    }

    private void waitForEvent(long waitMs, long observedSeq, boolean watchSystemUi) {
        if (waitMs <= 0L) {
            return;
        }
        long target = SystemClock.elapsedRealtime() + waitMs;
        synchronized (this.eventLock) {
            while (!this.disconnected) {
                long currentSeq = watchSystemUi ? this.allEventSeq : this.appEventSeq;
                if (this.eventListenerRegistered && currentSeq != observedSeq) {
                    break;
                }
                long remaining = target - SystemClock.elapsedRealtime();
                if (remaining <= 0L) {
                    break;
                }
                try {
                    this.eventLock.wait(remaining);
                } catch (InterruptedException ignored) {
                    Thread.currentThread().interrupt();
                    break;
                }
            }
        }
    }

    private void clearCacheSafe() {
        if (this.clearCacheMethod == null) {
            return;
        }
        try {
            this.clearCacheMethod.invoke(this.clearCacheTarget);
        } catch (Throwable ignored) {
            // Do not crash on vendor-specific clearCache() quirks.
        }
    }

    private AccessibilityNodeInfo activeRoot() {
        if (getRootMethod == null) return null;
        try {
            return (AccessibilityNodeInfo) getRootMethod.invoke(uiAutomation);
        } catch (ReflectiveOperationException | SecurityException unavailable) {
            return null; // Try the interactive windows instead.
        }
    }

    private List<AccessibilityWindowInfo> interactiveWindows() {
        List<AccessibilityWindowInfo> windows = new ArrayList<>();
        if (getWindowsMethod == null) return windows;
        try {
            Object raw = getWindowsMethod.invoke(uiAutomation);
            if (raw instanceof List<?>) {
                for (Object entry : (List<?>) raw) {
                    if (entry instanceof AccessibilityWindowInfo) windows.add((AccessibilityWindowInfo) entry);
                }
            }
        } catch (ReflectiveOperationException | SecurityException unavailable) {
            return windows; // Active-root-only capture on unsupported frameworks.
        }
        return windows;
    }

    private static void recycleWindows(List<AccessibilityWindowInfo> windows) {
        if (Build.VERSION.SDK_INT < 33) {
            for (AccessibilityWindowInfo window : windows) window.recycle();
        }
    }

    private static AccessibilityNodeInfo windowRoot(List<AccessibilityWindowInfo> windows) {
        for (AccessibilityWindowInfo window : windows) {
            if (window.isActive() || window.isFocused()) {
                AccessibilityNodeInfo root = window.getRoot();
                if (root != null) return root;
            }
        }
        for (AccessibilityWindowInfo window : windows) {
            if (window.getType() == AccessibilityWindowInfo.TYPE_APPLICATION) {
                AccessibilityNodeInfo root = window.getRoot();
                if (root != null) return root;
            }
        }
        return null;
    }

    private AccessibilityNodeInfo getActiveRoot() {
        AccessibilityNodeInfo root = activeRoot();
        if (root != null) return root;
        List<AccessibilityWindowInfo> windows = interactiveWindows();
        try {
            return windowRoot(windows);
        } finally {
            recycleWindows(windows);
        }
    }

    private static Display defaultDisplay() {
        try {
            Class<?> dmgClass = Class.forName("android.hardware.display.DisplayManagerGlobal");
            Method getInstance = dmgClass.getMethod("getInstance");
            Object dmg = getInstance.invoke(null);
            if (dmg == null) {
                return null;
            }
            Method getRealDisplay = dmgClass.getMethod("getRealDisplay", int.class);
            return (Display) getRealDisplay.invoke(dmg, 0);
        } catch (ReflectiveOperationException | SecurityException unavailable) {
            return null;
        }
    }

    private static Integer queryDisplayRotation() {
        Display display = defaultDisplay();
        if (display == null) return null;
        try {
            return display.getRotation();
        } catch (RuntimeException unavailable) {
            return null;
        }
    }

    private static Rect displayBounds() {
        Display display = defaultDisplay();
        Point size = new Point();
        if (display != null) {
            try {
                display.getRealSize(size);
            } catch (RuntimeException unavailable) {
                return new Rect(0, 0, Integer.MAX_VALUE, Integer.MAX_VALUE);
            }
        }
        // Even if the display service is unavailable, exclude negative screen coordinates.
        return new Rect(0, 0, size.x > 0 ? size.x : Integer.MAX_VALUE,
                size.y > 0 ? size.y : Integer.MAX_VALUE);
    }

    private static void recycleNode(AccessibilityNodeInfo node) {
        if (node == null || Build.VERSION.SDK_INT >= 33) {
            return;
        }
        try {
            node.recycle();
        } catch (Throwable ignored) {
            // Already recycled.
        }
    }

    private synchronized void disconnect() {
        if (this.disconnected) {
            return;
        }
        this.disconnected = true;
        synchronized (this.eventLock) {
            this.eventLock.notifyAll();
        }
        if (this.setEventListenerMethod != null && this.eventListenerRegistered) {
            try {
                this.setEventListenerMethod.invoke(this.uiAutomation, (Object) null);
            } catch (Throwable ignored) {
                // Best-effort teardown.
            }
            this.eventListenerRegistered = false;
        }
        if (this.disconnectMethod != null) {
            try {
                this.disconnectMethod.invoke(this.uiAutomation);
            } catch (Throwable ignored) {
                // Best-effort teardown.
            }
        }
        try {
            this.handlerThread.quitSafely();
        } catch (Throwable ignored) {
            // Best-effort looper shutdown.
        }
    }

    private static final class Request {
        String op;
        Long id;
        boolean includeInvisible;
        int maxNodes = DEFAULT_MAX_TRAVERSE_NODES;
        Long rawMaxNodes;
        Long rawTimeoutMs;
        Long rawQuietMs;
        String expectedPackage;
        boolean waitLoading;
        int minInteractiveNodes;
    }

    private static final class TraverseState {
        int totalNodes;
        int emittedNodes;
        int interactiveNodes;
        int textNodes;
        int loadingIndicators;

        void appendMetrics(StringBuilder sb) {
            sb.append(",\"interactiveNodes\":").append(interactiveNodes);
            sb.append(",\"textNodes\":").append(textNodes);
            sb.append(",\"loadingIndicators\":").append(loadingIndicators);
        }

        boolean truncated;
        final int maxNodes;
        final boolean includeInvisible;
        final StringBuilder nodesJson = new StringBuilder(4096);
        String rootPackage = "";

        TraverseState(boolean includeInvisible, int maxNodes) {
            this.includeInvisible = includeInvisible;
            this.maxNodes = Math.max(1, Math.min(DEFAULT_MAX_TRAVERSE_NODES, maxNodes));
        }
    }

    private static final Method PREFETCH_CHILD = Build.VERSION.SDK_INT >= 33 ? findPrefetchChild() : null;
    private static final Method PANE_TITLE = Build.VERSION.SDK_INT >= 28
            ? findZeroArgMethod(AccessibilityNodeInfo.class, "getPaneTitle") : null;
    private static final Method HEADING = Build.VERSION.SDK_INT >= 28
            ? findZeroArgMethod(AccessibilityNodeInfo.class, "isHeading") : null;

    private static Method findPrefetchChild() {
        try {
            return AccessibilityNodeInfo.class.getMethod("getChild", int.class, int.class);
        } catch (NoSuchMethodException | SecurityException unavailable) {
            return null;
        }
    }

    private static int hybridPrefetchFlag() {
        if (PREFETCH_CHILD == null) return 0;
        try {
            return AccessibilityNodeInfo.class.getField("FLAG_PREFETCH_DESCENDANTS_HYBRID").getInt(null);
        } catch (ReflectiveOperationException | SecurityException unavailable) {
            return 0;
        }
    }

    private static final int HYBRID = hybridPrefetchFlag();

    private static AccessibilityNodeInfo childAt(AccessibilityNodeInfo node, int index) {
        if (HYBRID != 0) {
            try {
                return (AccessibilityNodeInfo) PREFETCH_CHILD.invoke(node, index, HYBRID);
            } catch (ReflectiveOperationException unavailable) {
                return node.getChild(index);
            }
        }
        return node.getChild(index);
    }

    private static Object optionalMetadata(Method method, AccessibilityNodeInfo node) {
        if (method == null) return null;
        try {
            return method.invoke(node);
        } catch (ReflectiveOperationException unavailable) {
            return null; // Older implementations may not expose this attribute.
        }
    }

    private static void appendOptionalText(StringBuilder json, String key, CharSequence value) {
        if (value != null && !value.toString().trim().isEmpty()) {
            json.append(",\"").append(key).append("\":");
            appendJsonString(json, value.toString());
        }
    }

    private void traverseNode(AccessibilityNodeInfo node, int depth, TraverseState state, Rect clip) {
        if (node == null) {
            return;
        }
        if (depth > DEFAULT_MAX_DEPTH || state.totalNodes >= DEFAULT_MAX_TRAVERSE_NODES) {
            state.truncated = true;
            return;
        }

        boolean visible = node.isVisibleToUser();
        if (!state.includeInvisible && !visible) {
            return;
        }

        state.totalNodes += 1;

        CharSequence pkgCs = node.getPackageName();
        String pkg = pkgCs != null ? pkgCs.toString() : "";

        Rect bounds = new Rect();
        node.getBoundsInScreen(bounds);
        if (!bounds.intersect(clip) || bounds.isEmpty()) {
            bounds.setEmpty();
            visible = false;
            // A non-scrolling container can have visible children outside its own bounds.
            if (!state.includeInvisible && node.isScrollable()) return;
        }

        boolean isPassword = node.isPassword();
        CharSequence clsCs = node.getClassName();
        CharSequence textCs = isPassword ? null : node.getText();
        CharSequence descCs = isPassword ? null : node.getContentDescription();
        String cls = clsCs != null ? clsCs.toString() : "";
        String text = textCs != null ? textCs.toString() : "";
        String desc = descCs != null ? descCs.toString() : "";
        String resId = node.getViewIdResourceName();
        if (visible && !bounds.isEmpty()) {
            if (node.isClickable() || node.isLongClickable() || node.isEditable()
                    || node.isScrollable() || node.isCheckable()) {
                state.interactiveNodes++;
            }
            if (!text.trim().isEmpty() || !desc.trim().isEmpty()) {
                state.textNodes++;
            }
            if (node.isEnabled() && isLoadingIndicator(node, cls, resId, text)) {
                state.loadingIndicators++;
            }
        }

        boolean emit = visible || state.includeInvisible;
        if (emit && state.emittedNodes < state.maxNodes) {
            if (state.emittedNodes > 0) {
                state.nodesJson.append(',');
            }
            state.nodesJson.append("{\"class\":");
            appendJsonString(state.nodesJson, cls);
            state.nodesJson.append(",\"text\":");
            appendJsonString(state.nodesJson, text);
            state.nodesJson.append(",\"contentDesc\":");
            appendJsonString(state.nodesJson, desc);
            if (!isPassword) appendOptionalText(state.nodesJson, "errorText", node.getError());
            appendOptionalText(state.nodesJson, "paneTitle", (CharSequence) optionalMetadata(PANE_TITLE, node));
            if (Boolean.TRUE.equals(optionalMetadata(HEADING, node))) state.nodesJson.append(",\"heading\":true");
            state.nodesJson.append(",\"resourceId\":");
            appendJsonString(state.nodesJson, resId != null ? resId : "");
            state.nodesJson.append(",\"package\":");
            appendJsonString(state.nodesJson, pkg);
            state.nodesJson.append(",\"bounds\":[")
                    .append(bounds.left).append(',')
                    .append(bounds.top).append(',')
                    .append(bounds.right).append(',')
                    .append(bounds.bottom).append(']');
            state.nodesJson.append(",\"clickable\":").append(node.isClickable());
            state.nodesJson.append(",\"longClickable\":").append(node.isLongClickable());
            state.nodesJson.append(",\"scrollable\":").append(node.isScrollable());
            state.nodesJson.append(",\"editable\":").append(node.isEditable());
            state.nodesJson.append(",\"focused\":").append(node.isFocused());
            state.nodesJson.append(",\"enabled\":").append(node.isEnabled());
            state.nodesJson.append(",\"selected\":").append(node.isSelected());
            state.nodesJson.append(",\"password\":").append(isPassword);
            state.nodesJson.append(",\"checkable\":").append(node.isCheckable());
            state.nodesJson.append(",\"checked\":").append(node.isChecked());
            state.nodesJson.append(",\"visible\":").append(visible);
            state.nodesJson.append('}');
            state.emittedNodes += 1;
        } else if (emit) {
            state.truncated = true;
        }

        int childCount = node.getChildCount();
        for (int i = 0; i < childCount; i += 1) {
            if (state.totalNodes >= DEFAULT_MAX_TRAVERSE_NODES) {
                state.truncated = true;
                break;
            }
            AccessibilityNodeInfo child = childAt(node, i);
            if (child == null) {
                continue;
            }
            try {
                traverseNode(child, depth + 1, state, node.isScrollable() ? bounds : clip);
            } finally {
                recycleNode(child);
            }
        }
    }

    private String handlePing(Request req, long startNs) {
        StringBuilder sb = new StringBuilder(192);
        sb.append("{\"ok\":true,\"op\":\"ping\"");
        appendOptionalId(sb, req.id);
        sb.append(",\"protocolVersion\":").append(PROTOCOL_VERSION);
        sb.append(",\"sdkInt\":").append(Build.VERSION.SDK_INT);
        sb.append(",\"events\":").append(this.eventListenerRegistered);
        sb.append(",\"clearCacheMode\":");
        appendJsonString(sb, this.clearCacheMode);
        sb.append(",\"elapsedMs\":").append(elapsedMs(startNs)).append('}');
        return sb.toString();
    }

    private String handleWindow(Request req, long startNs) {
        clearCacheSafe();
        AccessibilityNodeInfo root = getActiveRoot();
        String pkg = "";
        try {
            if (root != null && root.getPackageName() != null) {
                pkg = root.getPackageName().toString();
            }
        } finally {
            recycleNode(root);
        }
        Integer rotation = queryDisplayRotation();
        StringBuilder sb = new StringBuilder(160);
        sb.append("{\"ok\":true,\"op\":\"window\"");
        appendOptionalId(sb, req.id);
        sb.append(",\"package\":");
        appendJsonString(sb, pkg);
        sb.append(",\"activity\":\"\"");
        sb.append(",\"rotation\":").append(rotation != null ? rotation.toString() : "null");
        sb.append(",\"elapsedMs\":").append(elapsedMs(startNs)).append('}');
        return sb.toString();
    }

    private static boolean isLoadingIndicator(AccessibilityNodeInfo node, String cls, String resId, String text) {
        String name = cls.substring(cls.lastIndexOf('.') + 1);
        if (EXCLUDED.matcher(name).find()) return false;
        String id = resId == null ? "" : resId;
        int marker = id.indexOf(":id/");
        if (marker >= 0) id = id.substring(marker + 4);
        String identity = CAMEL_BOUNDARY.matcher(name + " " + id).replaceAll("$1_$2");
        if (PROGRESS_BAR.matcher(identity).find()) {
            return node.getRangeInfo() == null && !NUMERIC_PROGRESS.matcher(text.trim()).matches();
        }
        return LOADING.matcher(identity).find();
    }

    private static Rect windowBounds(AccessibilityWindowInfo window, Rect display) {
        Rect bounds = new Rect();
        window.getBoundsInScreen(bounds);
        if (!bounds.intersect(display)) bounds.setEmpty();
        return bounds;
    }

    private static boolean isSystemBar(AccessibilityWindowInfo window, Rect bounds, Rect display, CharSequence pkg) {
        if (window.getType() != AccessibilityWindowInfo.TYPE_SYSTEM
                || pkg == null || !SYSTEM_UI_PACKAGE.contentEquals(pkg)) return false;
        // Titles may be localized, so always check edge geometry when the name doesn't match.
        CharSequence title = Build.VERSION.SDK_INT >= 24 ? window.getTitle() : null;
        if (title != null && SYSTEM_BAR.matcher(title).matches()) return true;
        return hasSystemBarGeometry(bounds, display);
    }

    private static boolean hasSystemBarGeometry(Rect bounds, Rect display) {
        return display.right != Integer.MAX_VALUE
                && display.bottom != Integer.MAX_VALUE
                && ((bounds.width() == display.width() && bounds.height() <= display.height() / 10
                    && (bounds.top == 0 || bounds.bottom == display.bottom))
                || (bounds.height() == display.height() && bounds.width() <= display.width() / 10
                    && (bounds.left == 0 || bounds.right == display.right)));
    }

    private static final Pattern SYSTEM_BAR = Pattern.compile(
            "(?:status|navigation|nav)[ _-]?bar.*", Pattern.CASE_INSENSITIVE);

    private TraverseState readTree(Request req) {
        clearCacheSafe();
        List<AccessibilityWindowInfo> windows = interactiveWindows();
        AccessibilityNodeInfo root = null;
        try {
            if (!confirmedSystemBarWindowIds.isEmpty()) {
                Set<Integer> currentIds = new HashSet<>();
                for (AccessibilityWindowInfo window : windows) currentIds.add(window.getId());
                confirmedSystemBarWindowIds.retainAll(currentIds);
            }
            Collections.sort(windows, (a, b) -> Integer.compare(b.getLayer(), a.getLayer()));
            root = activeRoot();
            if (root == null) root = windowRoot(windows);
            if (root == null) return null;
            TraverseState state = new TraverseState(req.includeInvisible, req.maxNodes);
            // Overlay packages must never satisfy the active-package guard.
            CharSequence activePackage = root.getPackageName();
            state.rootPackage = activePackage == null ? "" : activePackage.toString();
            Rect display = displayBounds();
            AccessibilityWindowInfo active = null;
            for (AccessibilityWindowInfo window : windows) {
                if (window.getId() == root.getWindowId()) {
                    active = window;
                    break;
                }
            }
            Rect viewport = display;
            if (active != null) {
                viewport = windowBounds(active, display);
            } else {
                AccessibilityWindowInfo owner = null;
                try {
                    owner = root.getWindow();
                } catch (SecurityException unavailable) {
                    // Active-root access can be granted without interactive-window access.
                    viewport = display;
                }
                if (owner != null) {
                    try {
                        viewport = windowBounds(owner, display);
                    } finally {
                        if (Build.VERSION.SDK_INT < 33) owner.recycle();
                    }
                }
            }
            traverseNode(root, 0, state, viewport);
            // Never infer stacking from unrelated windows if the active window disappeared.
            if (active == null) return state;
            // Root selection needs highest first, but later snapshot entries cover earlier ones.
            for (int i = windows.size() - 1; i >= 0; i--) {
                AccessibilityWindowInfo window = windows.get(i);
                if (window.getLayer() <= active.getLayer()) continue;
                if (window.getId() == active.getId()) continue;
                int type = window.getType();
                if (type != AccessibilityWindowInfo.TYPE_APPLICATION && type != AccessibilityWindowInfo.TYPE_SYSTEM) continue;
                Rect bounds = windowBounds(window, display);
                if (bounds.isEmpty() || !Rect.intersects(viewport, bounds)) continue;
                // Only skip previously verified SystemUI bars while they still look like bars.
                if (type == AccessibilityWindowInfo.TYPE_SYSTEM && !window.isActive() && !window.isFocused()
                        && confirmedSystemBarWindowIds.contains(window.getId())
                        && hasSystemBarGeometry(bounds, display)) continue;
                confirmedSystemBarWindowIds.remove(window.getId());
                AccessibilityNodeInfo overlay = window.getRoot();
                try {
                    if (overlay != null && overlay.getWindowId() != root.getWindowId()
                            && overlay.isVisibleToUser()) {
                        if (isSystemBar(window, bounds, display, overlay.getPackageName())) {
                            if (hasSystemBarGeometry(bounds, display)) {
                                confirmedSystemBarWindowIds.add(window.getId());
                            }
                            continue;
                        }
                        if (state.totalNodes >= DEFAULT_MAX_TRAVERSE_NODES) {
                            state.truncated = true;
                            break;
                        }
                        traverseNode(overlay, 0, state, bounds);
                    }
                } finally {
                    recycleNode(overlay);
                }
            }
            return state;
        } finally {
            recycleNode(root);
            recycleWindows(windows);
        }
    }

    private String handleTree(Request req, long startNs) {
        TraverseState state = readTree(req);
        if (state == null) {
            return buildErrorResponse(req.id, "UI_ROOT_UNAVAILABLE", "No active accessibility window root available.", startNs);
        }

        Integer rotation = queryDisplayRotation();
        StringBuilder sb = new StringBuilder(state.nodesJson.length() + 192);
        sb.append("{\"ok\":true,\"op\":\"tree\"");
        appendOptionalId(sb, req.id);
        sb.append(",\"package\":");
        appendJsonString(sb, state.rootPackage);
        sb.append(",\"activity\":\"\"");
        sb.append(",\"rotation\":").append(rotation != null ? rotation.toString() : "null");
        sb.append(",\"totalNodes\":").append(state.totalNodes);
        state.appendMetrics(sb);
        sb.append(",\"truncated\":").append(state.truncated);
        sb.append(",\"elapsedMs\":").append(elapsedMs(startNs));
        sb.append(",\"nodes\":[").append(state.nodesJson).append("]}");
        return sb.toString();
    }

    private static long clampLong(long value, long min, long max) {
        if (value < min) {
            return min;
        }
        if (value > max) {
            return max;
        }
        return value;
    }

    private String handleWaitSettle(Request req, long startNs) {
        if (req.rawTimeoutMs != null && req.rawTimeoutMs.longValue() < 0L) {
            return buildErrorResponse(req.id, "INVALID_REQUEST", "timeoutMs must be >= 0.", startNs);
        }
        long timeoutMs = req.rawTimeoutMs != null
                ? clampLong(req.rawTimeoutMs.longValue(), 0L, MAX_WAIT_SETTLE_TIMEOUT_MS)
                : DEFAULT_WAIT_SETTLE_TIMEOUT_MS;
        long quietMs = req.rawQuietMs != null
                ? clampLong(req.rawQuietMs.longValue(), MIN_WAIT_SETTLE_QUIET_MS, MAX_WAIT_SETTLE_QUIET_MS)
                : DEFAULT_WAIT_SETTLE_QUIET_MS;
        String expectedPackage = (req.expectedPackage != null && !req.expectedPackage.trim().isEmpty())
                ? req.expectedPackage.trim()
                : null;
        boolean watchSystemUi = SYSTEM_UI_PACKAGE.equals(expectedPackage);

        long anchorMs = SystemClock.elapsedRealtime();
        long deadlineMs = anchorMs + timeoutMs;
        boolean smart = req.waitLoading || req.minInteractiveNodes > 0;
        boolean packageMatched = expectedPackage == null;
        TraverseState state = null;
        boolean timedOut = false;
        boolean loading = false;
        boolean empty = false;
        while (true) {
            if (this.disconnected) break;
            long observedSeq;
            long lastEvt;
            synchronized (this.eventLock) {
                observedSeq = watchSystemUi ? this.allEventSeq : this.appEventSeq;
                lastEvt = watchSystemUi ? this.lastEventElapsedMs : this.lastAppEventElapsedMs;
            }
            if (!packageMatched && SystemClock.elapsedRealtime() < deadlineMs) {
                clearCacheSafe();
                packageMatched = expectedPackage.equals(getActiveRootPackage());
                if (packageMatched) anchorMs = SystemClock.elapsedRealtime();
            }
            long now = SystemClock.elapsedRealtime();
            long remaining = deadlineMs - now;
            long quietRemaining = quietMs - (now - Math.max(anchorMs, lastEvt));
            if (remaining > 0 && (!packageMatched || quietRemaining > 0)) {
                long slice = packageMatched ? quietRemaining : (this.eventListenerRegistered ? 120L : 60L);
                waitForEvent(Math.min(remaining, slice), observedSeq, watchSystemUi);
                continue;
            }

            state = readTree(req);
            remaining = deadlineMs - SystemClock.elapsedRealtime();
            if (state == null) {
                if (smart && remaining > 0) {
                    waitForEvent(Math.min(remaining, 120L), observedSeq, watchSystemUi);
                    continue;
                }
                return buildErrorResponse(req.id, "UI_ROOT_UNAVAILABLE", "No active accessibility window root available.", startNs);
            }
            packageMatched = expectedPackage == null || expectedPackage.equals(state.rootPackage);
            loading = smart && state.loadingIndicators > 0;
            empty = smart && (state.totalNodes == 0
                    || (state.interactiveNodes < req.minInteractiveNodes && (state.textNodes == 0 || state.totalNodes <= 2))
                    || (state.textNodes == 0 && state.interactiveNodes <= 1));
            timedOut = timeoutMs > 0 && remaining <= 0;
            if (!smart || remaining <= 0) break;
            synchronized (this.eventLock) {
                if (observedSeq != (watchSystemUi ? this.allEventSeq : this.appEventSeq)) continue;
            }
            if (packageMatched && !loading && !empty) break;
            waitForEvent(Math.min(remaining, 120L), observedSeq, watchSystemUi);
        }
        if (this.disconnected || state == null) {
            return buildErrorResponse(req.id, "UI_ROOT_UNAVAILABLE", "Daemon disconnected during settle.", startNs);
        }
        boolean settled = packageMatched && !timedOut && this.eventListenerRegistered && timeoutMs > 0L;
        String reason = !packageMatched ? "package_mismatch"
                : settled ? "settled"
                : loading ? "loading_timeout"
                : empty ? "empty_timeout"
                : !this.eventListenerRegistered ? "events_disabled" : "timeout";

        Integer rotation = queryDisplayRotation();
        StringBuilder sb = new StringBuilder(state.nodesJson.length() + 256);
        sb.append("{\"ok\":true,\"op\":\"wait_settle\"");
        appendOptionalId(sb, req.id);
        sb.append(",\"package\":");
        appendJsonString(sb, state.rootPackage);
        sb.append(",\"activity\":\"\"");
        sb.append(",\"rotation\":").append(rotation != null ? rotation.toString() : "null");
        sb.append(",\"totalNodes\":").append(state.totalNodes);
        sb.append(",\"truncated\":").append(state.truncated);
        state.appendMetrics(sb);
        sb.append(",\"settleReason\":");
        appendJsonString(sb, reason);
        sb.append(",\"settled\":").append(settled);
        sb.append(",\"timedOut\":").append(timedOut);
        sb.append(",\"eventsEnabled\":").append(this.eventListenerRegistered);
        sb.append(",\"elapsedMs\":").append(elapsedMs(startNs));
        sb.append(",\"nodes\":[").append(state.nodesJson).append("]}");
        return sb.toString();
    }

    private String handleQuit(Request req, long startNs) {
        StringBuilder sb = new StringBuilder(96);
        sb.append("{\"ok\":true,\"op\":\"quit\"");
        appendOptionalId(sb, req.id);
        sb.append(",\"elapsedMs\":").append(elapsedMs(startNs)).append('}');
        return sb.toString();
    }

    private static long elapsedMs(long startNs) {
        return Math.max(0L, (System.nanoTime() - startNs) / 1_000_000L);
    }

    private static void appendOptionalId(StringBuilder sb, Long id) {
        if (id != null) {
            sb.append(",\"id\":").append(id.longValue());
        }
    }

    private static String buildErrorResponse(Long id, String code, String message, long startNs) {
        StringBuilder sb = new StringBuilder(160);
        sb.append("{\"ok\":false");
        appendOptionalId(sb, id);
        sb.append(",\"code\":");
        appendJsonString(sb, code);
        sb.append(",\"error\":");
        appendJsonString(sb, message);
        sb.append(",\"elapsedMs\":").append(elapsedMs(startNs)).append('}');
        return sb.toString();
    }

    private static void appendJsonString(StringBuilder sb, String value) {
        sb.append('"');
        if (value != null) {
            for (int i = 0; i < value.length(); i += 1) {
                char ch = value.charAt(i);
                switch (ch) {
                    case '"':
                        sb.append("\\\"");
                        break;
                    case '\\':
                        sb.append("\\\\");
                        break;
                    case '\b':
                        sb.append("\\b");
                        break;
                    case '\f':
                        sb.append("\\f");
                        break;
                    case '\n':
                        sb.append("\\n");
                        break;
                    case '\r':
                        sb.append("\\r");
                        break;
                    case '\t':
                        sb.append("\\t");
                        break;
                    default:
                        if (ch < 0x20) {
                            String hex = Integer.toHexString(ch);
                            sb.append("\\u");
                            for (int z = hex.length(); z < 4; z += 1) {
                                sb.append('0');
                            }
                            sb.append(hex);
                        } else {
                            sb.append(ch);
                        }
                        break;
                }
            }
        }
        sb.append('"');
    }

    private static final class JsonParser {
        private final String input;
        private int pos;
        Long parsedId;

        JsonParser(String input) {
            this.input = input;
        }

        private void skipWs() {
            while (pos < input.length()) {
                char c = input.charAt(pos);
                if (c == ' ' || c == '\t' || c == '\r' || c == '\n') {
                    pos += 1;
                } else {
                    break;
                }
            }
        }

        private String readString() {
            if (pos >= input.length() || input.charAt(pos) != '"') {
                throw new IllegalArgumentException("Expected string.");
            }
            pos += 1;
            StringBuilder sb = new StringBuilder();
            while (pos < input.length()) {
                char c = input.charAt(pos++);
                if (c == '"') {
                    return sb.toString();
                }
                if (c == '\\') {
                    if (pos >= input.length()) {
                        throw new IllegalArgumentException("Unterminated escape sequence.");
                    }
                    char esc = input.charAt(pos++);
                    switch (esc) {
                        case '"': sb.append('"'); break;
                        case '\\': sb.append('\\'); break;
                        case '/': sb.append('/'); break;
                        case 'b': sb.append('\b'); break;
                        case 'f': sb.append('\f'); break;
                        case 'n': sb.append('\n'); break;
                        case 'r': sb.append('\r'); break;
                        case 't': sb.append('\t'); break;
                        case 'u':
                            if (pos + 4 > input.length()) {
                                throw new IllegalArgumentException("Invalid unicode escape.");
                            }
                            sb.append((char) Integer.parseInt(input.substring(pos, pos + 4), 16));
                            pos += 4;
                            break;
                        default:
                            throw new IllegalArgumentException("Invalid escape character.");
                    }
                } else {
                    sb.append(c);
                }
            }
            throw new IllegalArgumentException("Unterminated string.");
        }

        private long readLong() {
            int start = pos;
            if (pos < input.length() && input.charAt(pos) == '-') {
                pos += 1;
            }
            while (pos < input.length() && Character.isDigit(input.charAt(pos))) {
                pos += 1;
            }
            if (pos == start || (pos == start + 1 && input.charAt(start) == '-')) {
                throw new IllegalArgumentException("Expected integer.");
            }
            return Long.parseLong(input.substring(start, pos));
        }

        private boolean readBoolean() {
            if (input.startsWith("true", pos)) {
                pos += 4;
                return true;
            }
            if (input.startsWith("false", pos)) {
                pos += 5;
                return false;
            }
            throw new IllegalArgumentException("Expected boolean.");
        }

        private void skipValue() {
            skipWs();
            if (pos >= input.length()) {
                throw new IllegalArgumentException("Unexpected end of JSON.");
            }
            char c = input.charAt(pos);
            if (c == '"') {
                readString();
            } else if (c == 't' || c == 'f') {
                readBoolean();
            } else if (c == 'n' && input.startsWith("null", pos)) {
                pos += 4;
            } else if (c == '-' || Character.isDigit(c)) {
                while (pos < input.length()) {
                    char ch = input.charAt(pos);
                    if (ch == ',' || ch == '}' || ch == ']' || ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n') {
                        break;
                    }
                    pos += 1;
                }
            } else if (c == '{') {
                pos += 1;
                skipWs();
                if (pos < input.length() && input.charAt(pos) == '}') {
                    pos += 1;
                    return;
                }
                while (true) {
                    skipWs();
                    readString();
                    skipWs();
                    if (pos >= input.length() || input.charAt(pos++) != ':') {
                        throw new IllegalArgumentException("Expected ':'.");
                    }
                    skipValue();
                    skipWs();
                    if (pos >= input.length()) {
                        throw new IllegalArgumentException("Unterminated object.");
                    }
                    char sep = input.charAt(pos++);
                    if (sep == '}') {
                        return;
                    }
                    if (sep != ',') {
                        throw new IllegalArgumentException("Expected ',' or '}'.");
                    }
                }
            } else if (c == '[') {
                pos += 1;
                skipWs();
                if (pos < input.length() && input.charAt(pos) == ']') {
                    pos += 1;
                    return;
                }
                while (true) {
                    skipValue();
                    skipWs();
                    if (pos >= input.length()) {
                        throw new IllegalArgumentException("Unterminated array.");
                    }
                    char sep = input.charAt(pos++);
                    if (sep == ']') {
                        return;
                    }
                    if (sep != ',') {
                        throw new IllegalArgumentException("Expected ',' or ']'.");
                    }
                }
            } else {
                throw new IllegalArgumentException("Unexpected JSON token.");
            }
        }

        Request parseRequest() {
            Request req = new Request();
            skipWs();
            if (pos >= input.length() || input.charAt(pos++) != '{') {
                throw new IllegalArgumentException("Expected JSON object.");
            }
            skipWs();
            if (pos < input.length() && input.charAt(pos) == '}') {
                pos += 1;
                return req;
            }
            while (true) {
                skipWs();
                String key = readString();
                skipWs();
                if (pos >= input.length() || input.charAt(pos++) != ':') {
                    throw new IllegalArgumentException("Expected ':'.");
                }
                skipWs();
                if ("op".equals(key)) {
                    req.op = readString();
                } else if ("id".equals(key)) {
                    req.id = readLong();
                    this.parsedId = req.id;
                } else if ("includeInvisible".equals(key)) {
                    req.includeInvisible = readBoolean();
                } else if ("maxNodes".equals(key)) {
                    req.rawMaxNodes = readLong();
                    long rawMax = req.rawMaxNodes.longValue();
                    if (rawMax > DEFAULT_MAX_TRAVERSE_NODES) {
                        req.maxNodes = DEFAULT_MAX_TRAVERSE_NODES;
                    } else if (rawMax < 1) {
                        req.maxNodes = 0;
                    } else {
                        req.maxNodes = (int) rawMax;
                    }
                } else if ("timeoutMs".equals(key)) {
                    req.rawTimeoutMs = readLong();
                } else if ("quietMs".equals(key)) {
                    req.rawQuietMs = readLong();
                } else if ("waitLoading".equals(key)) {
                    req.waitLoading = readBoolean();
                } else if ("minInteractiveNodes".equals(key)) {
                    req.minInteractiveNodes = (int) clampLong(readLong(), 0L, Integer.MAX_VALUE);
                } else if ("expectedPackage".equals(key)) {
                    if (pos < input.length() && input.startsWith("null", pos)) {
                        pos += 4;
                        req.expectedPackage = null;
                    } else {
                        req.expectedPackage = readString();
                    }
                } else {
                    skipValue();
                }
                skipWs();
                if (pos >= input.length()) {
                    throw new IllegalArgumentException("Unterminated JSON object.");
                }
                char sep = input.charAt(pos++);
                if (sep == '}') {
                    break;
                }
                if (sep != ',') {
                    throw new IllegalArgumentException("Expected ',' or '}'.");
                }
            }
            skipWs();
            if (pos != input.length()) {
                throw new IllegalArgumentException("Trailing characters after JSON object.");
            }
            return req;
        }
    }

    private static void writeLine(BufferedWriter writer, String jsonLine) throws IOException {
        writer.write(jsonLine);
        writer.write('\n');
        writer.flush();
    }

    public static void main(String[] args) {
        final UiDaemon daemon;
        try {
            daemon = new UiDaemon();
        } catch (Throwable err) {
            String msg = err.getMessage() != null ? err.getMessage() : err.getClass().getSimpleName();
            System.err.println("palmo-ui-daemon init failed: " + msg);
            System.exit(1);
            return;
        }

        Runtime.getRuntime().addShutdownHook(new Thread(daemon::disconnect, "palmo-ui-daemon-shutdown"));

        try (
                BufferedReader reader = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
                BufferedWriter writer = new BufferedWriter(new OutputStreamWriter(System.out, StandardCharsets.UTF_8))
        ) {
            String line;
            while ((line = reader.readLine()) != null) {
                if (line.trim().isEmpty()) {
                    continue;
                }
                long startNs = System.nanoTime();
                Request req;
                JsonParser parser = new JsonParser(line);
                try {
                    req = parser.parseRequest();
                } catch (IllegalArgumentException parseErr) {
                    writeLine(writer, buildErrorResponse(parser.parsedId, "INVALID_REQUEST", parseErr.getMessage(), startNs));
                    continue;
                }

                if (req.op == null || req.op.isEmpty()) {
                    writeLine(writer, buildErrorResponse(req.id, "INVALID_REQUEST", "Missing required field 'op'.", startNs));
                    continue;
                }
                if (req.rawMaxNodes != null && req.rawMaxNodes.longValue() < 1) {
                    writeLine(writer, buildErrorResponse(req.id, "INVALID_REQUEST", "maxNodes must be >= 1.", startNs));
                    continue;
                }

                try {
                    if ("ping".equals(req.op)) {
                        writeLine(writer, daemon.handlePing(req, startNs));
                    } else if ("window".equals(req.op)) {
                        writeLine(writer, daemon.handleWindow(req, startNs));
                    } else if ("tree".equals(req.op)) {
                        writeLine(writer, daemon.handleTree(req, startNs));
                    } else if ("wait_settle".equals(req.op)) {
                        writeLine(writer, daemon.handleWaitSettle(req, startNs));
                    } else if ("quit".equals(req.op)) {
                        writeLine(writer, daemon.handleQuit(req, startNs));
                        break;
                    } else {
                        writeLine(writer, buildErrorResponse(req.id, "UNKNOWN_OP", "Unsupported op: " + req.op, startNs));
                    }
                } catch (Throwable opErr) {
                    String msg = opErr.getMessage() != null ? opErr.getMessage() : opErr.getClass().getSimpleName();
                    writeLine(writer, buildErrorResponse(req.id, "DAEMON_OP_FAILED", msg, startNs));
                }
            }
        } catch (IOException ignored) {
            // Broken pipe / stdin EOF terminates cleanly.
        } finally {
            daemon.disconnect();
        }
    }
}
