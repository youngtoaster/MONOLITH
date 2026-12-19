package com.monolith.monolink.nearbyqa;

import android.annotation.TargetApi;
import android.content.Context;
import android.content.pm.PackageManager;
import android.net.ConnectivityManager;
import android.net.LinkAddress;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.RouteInfo;
import android.net.nsd.NsdManager;
import android.net.nsd.NsdServiceInfo;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.Executor;
import java.util.function.BooleanSupplier;

/** Isolated QA primitive, not registered with Tauri, a stock Android Activity, or IPC. */
@TargetApi(34)
final class NearbyWifiDiscovery {
    private static final long DISCOVERY_LIMIT_MS = 20_000L;
    private static final long PULSE_MS = 400L;
    private static final String LOCAL_PERMISSION = "android.permission.ACCESS_LOCAL_NETWORK";

    enum State { SCANNING, STOPPED, PERMISSION_REQUIRED, UNAVAILABLE }

    interface Observer {
        // Generic label, transient candidate ID and remaining TTL only.
        void onNearby(State state, List<NearbyHints.Row> rows);
    }

    /** Opaque to JS. Must be revalidated by the future native pairing layer before dialing. */
    static final class Hint {
        final Network wifi;
        final Inet4Address address;
        final int port;
        final long expiresAtElapsed;
        Hint(Network wifi, NearbyHints.Entry entry) {
            this.wifi = wifi; this.address = entry.address; this.port = entry.port;
            this.expiresAtElapsed = entry.expiresAt;
        }
    }

    private static final class Scope {
        final Network network;
        final String interfaceName;
        final Inet4Address local;
        final int prefix;
        Scope(Network network, String interfaceName, Inet4Address local, int prefix) {
            this.network = network; this.interfaceName = interfaceName; this.local = local; this.prefix = prefix;
        }
        boolean same(Scope other) {
            return other != null && network.equals(other.network) && interfaceName.equals(other.interfaceName)
                    && local.equals(other.local) && prefix == other.prefix;
        }
    }

    private final Context context;
    private final ConnectivityManager connectivity;
    private final NsdManager nsd;
    private final BooleanSupplier foreground;
    private final Observer observer;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Executor uiExecutor;
    private Scan current;

    NearbyWifiDiscovery(Context context, BooleanSupplier foreground, Observer observer) {
        this.context = Objects.requireNonNull(context);
        this.foreground = Objects.requireNonNull(foreground);
        this.observer = Objects.requireNonNull(observer);
        connectivity = context.getSystemService(ConnectivityManager.class);
        nsd = context.getSystemService(NsdManager.class);
        uiExecutor = task -> handler.post(task);
    }

    // Main thread, from an explicit user gesture and a native-selected current Wi-Fi Network.
    // Never take a Network, hostname or untrusted string from a renderer.
    boolean start(Network selectedWifi) {
        requireMain();
        if (current != null) return false;
        if (Build.VERSION.SDK_INT < 34 || connectivity == null || nsd == null || !foreground.getAsBoolean()) {
            observer.onNearby(State.UNAVAILABLE, Collections.emptyList());
            return false;
        }
        if (!hasPermission()) {
            observer.onNearby(State.PERMISSION_REQUIRED, Collections.emptyList());
            return false;
        }
        Scope scope;
        try { scope = readScope(selectedWifi); } catch (RuntimeException ignored) { scope = null; }
        if (scope == null) {
            observer.onNearby(State.UNAVAILABLE, Collections.emptyList());
            return false;
        }
        Scan scan = new Scan(scope);
        current = scan;
        try {
            connectivity.registerDefaultNetworkCallback(scan.networkListener, handler);
            scan.networkRegistered = true;
            // Never use the overload that searches all networks, a NetworkRequest,
            // raw multicast/unicast scans, or a null Network fallback.
            nsd.discoverServices(NearbyHints.SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD,
                    scope.network, uiExecutor, scan.discovery);
            scan.discoveryRegistered = true;
            if (!valid(scan)) return false;
            handler.postDelayed(scan.pulse, PULSE_MS);
            publish(scan);
            return true;
        } catch (RuntimeException error) {
            finish(scan, hasPermission() ? State.UNAVAILABLE : State.PERMISSION_REQUIRED);
            return false;
        }
    }

    void stop() {
        requireMain();
        if (current != null) finish(current, State.STOPPED);
    }

    Hint take(String candidateId) {
        requireMain();
        Scan scan = current;
        if (scan == null || !valid(scan) || candidateId == null || candidateId.length() != 36) return null;
        NearbyHints.Entry entry = scan.hints.take(candidateId, SystemClock.elapsedRealtime());
        if (entry == null) return null;
        boolean eligible;
        try { eligible = routeFor(scan.scope, entry.address) && valid(scan); }
        catch (RuntimeException ignored) { eligible = false; }
        finish(scan, State.STOPPED);
        return eligible ? new Hint(scan.scope.network, entry) : null;
    }

    private final class Scan {
        final Scope scope;
        final long deadline = SystemClock.elapsedRealtime() + DISCOVERY_LIMIT_MS;
        final NearbyHints hints = new NearbyHints();
        final Map<String, Info> infos = new LinkedHashMap<>();
        boolean networkRegistered;
        boolean discoveryRegistered;
        boolean retryStop;
        final Runnable pulse = new Runnable() {
            @Override public void run() {
                if (valid(Scan.this)) {
                    publish(Scan.this);
                    if (current == Scan.this) handler.postDelayed(this, PULSE_MS);
                }
            }
        };
        final ConnectivityManager.NetworkCallback networkListener = new ConnectivityManager.NetworkCallback() {
            @Override public void onAvailable(Network network) { valid(Scan.this); }
            @Override public void onLost(Network network) {
                if (scope.network.equals(network)) finish(Scan.this, State.UNAVAILABLE);
                else valid(Scan.this);
            }
            @Override public void onCapabilitiesChanged(Network network, NetworkCapabilities caps) { valid(Scan.this); }
            @Override public void onLinkPropertiesChanged(Network network, LinkProperties links) { valid(Scan.this); }
        };
        final NsdManager.DiscoveryListener discovery = new NsdManager.DiscoveryListener() {
            @Override public void onDiscoveryStarted(String type) {
                if (NearbyHints.canonicalType(type) == null) finish(Scan.this, State.UNAVAILABLE);
                else valid(Scan.this);
            }
            @Override public void onDiscoveryStopped(String type) { finish(Scan.this, State.STOPPED); }
            @Override public void onStartDiscoveryFailed(String type, int error) {
                finish(Scan.this, hasPermission() ? State.UNAVAILABLE : State.PERMISSION_REQUIRED);
            }
            @Override public void onStopDiscoveryFailed(String type, int error) { retryDiscoveryStop(Scan.this); }
            @Override public void onServiceFound(NsdServiceInfo info) { found(Scan.this, info); }
            @Override public void onServiceLost(NsdServiceInfo info) {
                if (!valid(Scan.this)) return;
                String key = NearbyHints.suffix(info.getServiceName());
                if (key == null || NearbyHints.canonicalType(info.getServiceType()) == null
                        || (info.getNetwork() != null && !scope.network.equals(info.getNetwork()))) return;
                Info active = infos.get(key);
                if (active != null) removeInfo(active, true);
            }
        };

        Scan(Scope scope) { this.scope = scope; }
    }

    private final class Info implements NsdManager.ServiceInfoCallback {
        final Scan scan;
        final String key;
        final String instance;
        Info(Scan scan, String key, String instance) {
            this.scan = scan; this.key = key; this.instance = instance;
        }
        @Override public void onServiceInfoCallbackRegistrationFailed(int error) { removeInfo(this, false); }
        @Override public void onServiceInfoCallbackUnregistered() { removeInfo(this, false); }
        @Override public void onServiceLost() { removeInfo(this, true); }
        @Override public void onServiceUpdated(NsdServiceInfo info) {
            if (!valid(scan) || scan.infos.get(key) != this) return;
            Inet4Address address;
            try { address = uniquePrivateEndpoint(scan, info); }
            catch (RuntimeException ignored) { address = null; }
            if (!instance.equals(info.getServiceName()) || address == null ||
                    NearbyHints.canonicalType(info.getServiceType()) == null) {
                scan.hints.remove(instance);
            } else {
                scan.hints.update(instance, info.getServiceType(), info.getAttributes(), scan.scope.local,
                        scan.scope.prefix, address, info.getPort(), SystemClock.elapsedRealtime());
            }
            publish(scan);
        }
    }

    private void found(Scan scan, NsdServiceInfo info) {
        if (!valid(scan) || !scan.scope.network.equals(info.getNetwork())
                || NearbyHints.canonicalType(info.getServiceType()) == null) return;
        String instance = info.getServiceName();
        String key = NearbyHints.suffix(instance);
        if (key == null || scan.infos.containsKey(key) || scan.infos.size() >= NearbyHints.CAPACITY) return;
        Info watch = new Info(scan, key, instance);
        scan.infos.put(key, watch);
        try {
            // The OS-produced service info already carries the pinned Network.
            // Never resolve a hostname, synthetic info or a null-network service.
            nsd.registerServiceInfoCallback(info, uiExecutor, watch);
        } catch (RuntimeException error) {
            removeInfo(watch, false);
        }
    }

    private void removeInfo(Info watch, boolean unregister) {
        Scan scan = watch.scan;
        if (scan.infos.get(watch.key) != watch) return;
        scan.infos.remove(watch.key);
        scan.hints.remove(watch.instance);
        if (unregister) quietly(() -> nsd.unregisterServiceInfoCallback(watch));
        if (valid(scan)) publish(scan);
    }

    private Inet4Address uniquePrivateEndpoint(Scan scan, NsdServiceInfo info) {
        if (!scan.scope.network.equals(info.getNetwork())) return null;
        List<InetAddress> addresses = info.getHostAddresses();
        if (addresses.size() > 8) return null;
        Inet4Address candidate = null;
        for (InetAddress address : addresses) {
            if (!(address instanceof Inet4Address)) continue; // no IPv6 fallback
            Inet4Address ip = (Inet4Address) address;
            if (!routeFor(scan.scope, ip) || candidate != null && !candidate.equals(ip)) return null;
            candidate = ip;
        }
        return candidate;
    }

    private Scope readScope(Network selected) {
        if (selected == null || selected.getNetworkHandle() == 0 || !selected.equals(connectivity.getActiveNetwork())) return null;
        NetworkCapabilities caps = connectivity.getNetworkCapabilities(selected);
        LinkProperties links = connectivity.getLinkProperties(selected);
        if (caps == null || links == null || !caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
                || !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
                || caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_WIFI_P2P)
                || caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)
                || caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)
                || caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)
                || caps.hasTransport(NetworkCapabilities.TRANSPORT_BLUETOOTH)
                || caps.hasTransport(NetworkCapabilities.TRANSPORT_USB)
                || caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI_AWARE)
                || caps.hasTransport(NetworkCapabilities.TRANSPORT_LOWPAN)
                || caps.hasTransport(NetworkCapabilities.TRANSPORT_THREAD)
                || Build.VERSION.SDK_INT >= 35 && caps.hasTransport(NetworkCapabilities.TRANSPORT_SATELLITE)) return null;
        String iface = links.getInterfaceName();
        if (iface == null || iface.isEmpty()) return null;
        LinkAddress local = null;
        for (LinkAddress address : links.getLinkAddresses()) {
            InetAddress ip = address.getAddress();
            if (!(ip instanceof Inet4Address) || !NearbyHints.privateIpv4((Inet4Address) ip)
                    || address.getPrefixLength() < 16 || address.getPrefixLength() > 30) continue;
            if (local != null) return null;
            local = address;
        }
        if (local == null || !selected.equals(connectivity.getActiveNetwork())) return null;
        return new Scope(selected, iface, (Inet4Address) local.getAddress(), local.getPrefixLength());
    }

    private boolean routeFor(Scope scope, Inet4Address destination) {
        if (!NearbyHints.onSubnet(scope.local, scope.prefix, destination)
                || !scope.same(readScope(scope.network))) return false;
        LinkProperties links = connectivity.getLinkProperties(scope.network);
        if (links == null || !scope.interfaceName.equals(links.getInterfaceName())) return false;
        RouteInfo best = null;
        boolean tie = false;
        for (RouteInfo route : links.getRoutes()) {
            if (!route.getDestination().contains(destination)) continue;
            if (best == null || route.getDestination().getPrefixLength() > best.getDestination().getPrefixLength()) {
                best = route;
                tie = false;
            } else if (route.getDestination().getPrefixLength() == best.getDestination().getPrefixLength()) {
                tie = true;
            }
        }
        return best != null && !tie && best.getDestination().getPrefixLength() == scope.prefix
                && best.getDestination().contains(scope.local) && scope.interfaceName.equals(best.getInterface())
                && !best.isDefaultRoute() && !best.hasGateway()
                && scope.network.equals(connectivity.getActiveNetwork());
    }

    private boolean valid(Scan scan) {
        if (current != scan) return false;
        if (!foreground.getAsBoolean() || SystemClock.elapsedRealtime() >= scan.deadline) {
            finish(scan, State.STOPPED);
            return false;
        }
        if (!hasPermission()) {
            finish(scan, State.PERMISSION_REQUIRED);
            return false;
        }
        try {
            if (scan.scope.same(readScope(scan.scope.network))) return true;
        } catch (RuntimeException ignored) {
            // Framework observations can race loss/revocation. Never change networks.
        }
        finish(scan, State.UNAVAILABLE);
        return false;
    }

    private boolean hasPermission() {
        return Build.VERSION.SDK_INT < 37 || context.getApplicationInfo().targetSdkVersion < 37
                || context.checkSelfPermission(LOCAL_PERMISSION) == PackageManager.PERMISSION_GRANTED;
    }

    private void publish(Scan scan) {
        if (current == scan) observer.onNearby(State.SCANNING, scan.hints.rows(SystemClock.elapsedRealtime()));
    }

    private void finish(Scan scan, State state) {
        if (current != scan) return;
        current = null; // callbacks queued by unregistration immediately lose ownership
        handler.removeCallbacks(scan.pulse);
        List<Info> watches = new ArrayList<>(scan.infos.values());
        scan.infos.clear();
        scan.hints.clear();
        for (Info i : watches) quietly(() -> nsd.unregisterServiceInfoCallback(i));
        if (scan.discoveryRegistered) {
            try { nsd.stopServiceDiscovery(scan.discovery); } catch (RuntimeException ignored) { retryDiscoveryStop(scan); }
        }
        if (scan.networkRegistered) quietly(() -> connectivity.unregisterNetworkCallback(scan.networkListener));
        observer.onNearby(state, Collections.emptyList());
    }

    private void retryDiscoveryStop(Scan scan) {
        if (scan.retryStop || !scan.discoveryRegistered) return;
        scan.retryStop = true; // one cleanup retry, never a discovery/reconnect retry
        handler.postDelayed(() -> quietly(() -> nsd.stopServiceDiscovery(scan.discovery)), 100L);
    }

    private static void requireMain() {
        if (Looper.myLooper() != Looper.getMainLooper()) throw new IllegalStateException("Discovery requires the main thread");
    }

    private static void quietly(Runnable cleanup) {
        try { cleanup.run(); } catch (RuntimeException ignored) { /* old scan cannot own or publish rows */ }
    }
}
