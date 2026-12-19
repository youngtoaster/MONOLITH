package com.monolith.monolink.nearbyqa;

import java.net.Inet4Address;
import java.net.InetAddress;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;

public final class NearbyHintsSmoke {
    private static final String TYPE = "_monolink._tcp.";
    private static final String ROOM = "MONOLITH Studio Q1Z9m8";
    private static final Map<String, byte[]> V1 = Collections.singletonMap("v", new byte[] {49});
    private static final long NOW = 1000L;
    static Inet4Address ip(int... values) throws Exception {
        byte[] raw = new byte[4];
        for (int i = 0; i < 4; i++) raw[i] = (byte) values[i];
        return (Inet4Address) InetAddress.getByAddress(raw);
    }
    private static void check(boolean passed, String description) {
        if (!passed) throw new AssertionError(description);
    }
    public static void main(String[] args) throws Exception {
        Inet4Address local = ip(192, 168, 2, 10), host = ip(192, 168, 2, 55);
        check(NearbyHints.SERVICE_TYPE.equals(NearbyHints.canonicalType(TYPE)), "trailing dot");
        check(NearbyHints.SERVICE_TYPE.equals(NearbyHints.canonicalType("_MONOLINK._TCP.LOCAL.")), "local domain and case");
        for (String bad : Arrays.asList("_http._tcp.", "_monolink._tcp.example.", "_monolink._udp.", " _monolink._tcp.", ""))
            check(NearbyHints.canonicalType(bad) == null, "reject other types");
        check("Q1Z9M8".equals(NearbyHints.suffix(ROOM)), "stable generic suffix");
        for (String bad : Arrays.asList("MONOLITH Studio Q1Z9M", "MONOLITH Studio Q1Z9M9999",
                "MONOLITH Studio AAAAA!", "MONOLITH Studio été999", "Desktop Project ABC123",
                "MONOLITH Studio ABC123.local.", "MONOLITH Studio ABC123\n"))
            check(NearbyHints.suffix(bad) == null, "reject arbitrary identity");
        Map<String, byte[]> tooMany = new LinkedHashMap<>(V1);
        tooMany.put("project", "example".getBytes(StandardCharsets.US_ASCII));
        check(NearbyHints.protocolV1(V1) && !NearbyHints.protocolV1(tooMany) &&
                !NearbyHints.protocolV1(Collections.singletonMap("v", new byte[] {49, 0})), "exact minimal TXT");
        check(NearbyHints.onSubnet(local, 24, host), "same private subnet");
        for (Inet4Address bad : Arrays.asList(local, ip(192,168,2,0), ip(192,168,2,255),
                ip(192,168,3,55), ip(1,2,3,4), ip(127,0,0,1), ip(169,254,2,55)))
            check(!NearbyHints.onSubnet(local, 24, bad), "reject unsafe network address");
        for (int prefix : new int[] {0, 8, 15, 31, 32})
            check(!NearbyHints.onSubnet(local, prefix, host), "reject broad or unusable subnet");
        NearbyHints state = new NearbyHints();
        state.update(ROOM, TYPE, V1, local, 24, host, 51234, NOW);
        check(state.rows(NOW).size() == 1, "accept single matching hint");
        NearbyHints.Row row = state.rows(NOW).get(0);
        String original = row.candidateId;
        check("MONOLITH Studio Q1Z9M8".equals(row.label) && row.ttlMs == NearbyHints.TTL_MS, "safe generic row");
        check(NearbyHints.Row.class.getDeclaredFields().length == 3, "exact row fields");
        state.update(ROOM, TYPE, V1, local, 24, host, 51234, NOW + 1);
        check(original.equals(state.rows(NOW + 1).get(0).candidateId), "refresh same candidate");
        state.update(ROOM, TYPE, V1, local, 24, host, 51235, NOW + 2);
        row = state.rows(NOW + 2).get(0);
        check(!original.equals(row.candidateId) && state.take(original, NOW + 2) == null, "changed endpoint revokes old candidate");
        check(state.take(row.candidateId, NOW + 2).port == 51235, "one-use native hint");
        check(state.take(row.candidateId, NOW + 2) == null && state.rows(NOW + 2).isEmpty(), "no hint replay");
        state.update(ROOM, TYPE, V1, local, 24, host, 0, NOW);
        check(state.rows(NOW).isEmpty(), "reject invalid port");
        state.update(ROOM, TYPE, V1, local, 24, host, 51234, NOW);
        check(state.rows(NOW + NearbyHints.TTL_MS).isEmpty(), "expired row removed");
        for (int n = 0; n < 24; n++) state.update("MONOLITH Studio CANDID" + n, TYPE, V1, local, 24, host, 51234, NOW);
        check(state.rows(NOW).size() == NearbyHints.CAPACITY, "bound discovery rows");
        state.remove("MONOLITH Studio CANDID1");
        check(state.rows(NOW).size() == NearbyHints.CAPACITY - 1, "lost service removed");
        state.clear();
        check(state.rows(NOW).isEmpty(), "scan stop clears ephemeral hints");
        System.out.println("NearbyHints: type/TXT/name, subnet and port policy, fast expiry, one-use, replay and bounds passed");
    }
}
