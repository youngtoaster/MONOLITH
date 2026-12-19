package com.monolith.monolink.nearbyqa;

import java.net.Inet4Address;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Discovery hints are not authenticated and cannot authorize or open a connection. */
final class NearbyHints {
    static final String SERVICE_TYPE = "_monolink._tcp";
    static final String PREFIX = "MONOLITH Studio ";
    static final int CAPACITY = 8;
    static final long TTL_MS = 12_000L;
    private static final byte[] VERSION = "1".getBytes(StandardCharsets.US_ASCII);
    private static final Pattern INSTANCE = Pattern.compile("MONOLITH Studio ([A-Za-z0-9]{6,8})");

    static String canonicalType(String raw) {
        if (raw == null) return null;
        String type = raw.toLowerCase(Locale.ROOT);
        return type.equals(SERVICE_TYPE) || type.equals(SERVICE_TYPE + ".") ||
                type.equals(SERVICE_TYPE + ".local.") ? SERVICE_TYPE : null;
    }

    static String suffix(String instance) {
        if (instance == null || instance.length() > PREFIX.length() + 8) return null;
        Matcher m = INSTANCE.matcher(instance);
        return m.matches() ? m.group(1).toUpperCase(Locale.ROOT) : null;
    }

    static boolean protocolV1(Map<String, byte[]> attributes) {
        return attributes != null && attributes.size() == 1 && Arrays.equals(VERSION, attributes.get("v"));
    }

    static boolean privateIpv4(Inet4Address ip) {
        byte[] bytes = ip.getAddress();
        int a = bytes[0] & 255, b = bytes[1] & 255;
        return a == 10 || a == 172 && b >= 16 && b <= 31 || a == 192 && b == 168;
    }

    private static int bits(Inet4Address ip) {
        byte[] b = ip.getAddress();
        return (b[0] & 255) << 24 | (b[1] & 255) << 16 | (b[2] & 255) << 8 | b[3] & 255;
    }

    static boolean onSubnet(Inet4Address local, int prefix, Inet4Address candidate) {
        if (local == null || candidate == null || prefix < 16 || prefix > 30 || !privateIpv4(local) || !privateIpv4(candidate) ||
                local.equals(candidate)) return false;
        int mask = -1 << (32 - prefix);
        int l = bits(local), r = bits(candidate);
        int lh = l & ~mask, rh = r & ~mask;
        return (l & mask) == (r & mask) && lh != 0 && lh != ~mask && rh != 0 && rh != ~mask;
    }

    /** Only these fields could cross a future bundled UI boundary. Never serialize Entry. */
    static final class Row {
        final String candidateId;
        final String label;
        final long ttlMs;
        Row(String candidateId, String label, long ttlMs) {
            this.candidateId = candidateId; this.label = label; this.ttlMs = ttlMs;
        }
    }

    /** A one-use native hint; it is not a pairing token and should not be persisted. */
    static final class Entry {
        final String id;
        final String label;
        final Inet4Address address;
        final int port;
        final long expiresAt;
        Entry(String id, String label, Inet4Address address, int port, long expiresAt) {
            this.id = id; this.label = label; this.address = address;
            this.port = port; this.expiresAt = expiresAt;
        }
    }

    private final Map<String, Entry> entries = new LinkedHashMap<>();

    void update(String instance, String type, Map<String, byte[]> attrs,
                Inet4Address selectedIpv4, int prefix, Inet4Address candidate, int port, long now) {
        expire(now);
        String suffix = suffix(instance);
        if (suffix == null || canonicalType(type) == null || !protocolV1(attrs)
                || port < 1 || port > 65535 || candidate == null || !onSubnet(selectedIpv4, prefix, candidate)) {
            entries.remove(instance);
            return;
        }
        Entry old = entries.get(instance);
        if (old == null && entries.size() >= CAPACITY) return;
        String id = old != null && candidate.equals(old.address) && old.port == port
                ? old.id : UUID.randomUUID().toString();
        entries.put(instance, new Entry(id, PREFIX + suffix, candidate, port, now + TTL_MS));
    }

    List<Row> rows(long now) {
        expire(now);
        List<Row> result = new ArrayList<>();
        for (Entry e : entries.values()) result.add(new Row(e.id, e.label, e.expiresAt - now));
        return Collections.unmodifiableList(result);
    }

    Entry take(String id, long now) {
        expire(now);
        for (Map.Entry<String, Entry> item : entries.entrySet()) {
            if (item.getValue().id.equals(id)) {
                Entry entry = item.getValue();
                entries.clear();
                return entry;
            }
        }
        return null;
    }

    void remove(String instance) { entries.remove(instance); }
    void clear() { entries.clear(); }
    private void expire(long now) { entries.entrySet().removeIf(item -> item.getValue().expiresAt <= now); }
}
