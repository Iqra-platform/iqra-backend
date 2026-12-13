package org.iqra.controlplane.security;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.Arrays;
import java.util.Base64;
import java.util.Map;
import org.junit.jupiter.api.Test;

class ServiceSignaturesTest {
    private static final Instant TIME = Instant.ofEpochSecond(1797033600);
    private static final String METHOD = "POST";
    private static final String PATH = "/internal/ingest";
    private static final byte[] BODY = "{\"messages\":[]}\n".getBytes(StandardCharsets.UTF_8);
    // Generated independently with Node's HMAC over the Gateway canonical input.
    private static final String GATEWAY_SIGNATURE =
            "t=1797033600,v1=d980872febf84a78cc61eb32ba0bf13a83edcd0ba22ecb2cc75425519f37c23c";

    @Test
    void interoperatesWithGatewayOnRawBodyAndBoundaryTimes() {
        ServiceSignatures auth = new ServiceSignatures(Map.of("v1", key(17)));
        assertEquals(GATEWAY_SIGNATURE, auth.sign("v1", METHOD, PATH, BODY, TIME));
        assertTrue(auth.verify("v1", GATEWAY_SIGNATURE, METHOD, PATH, BODY, TIME.minusSeconds(300)));
        assertTrue(auth.verify("v1", GATEWAY_SIGNATURE, METHOD, PATH, BODY, TIME.plusSeconds(300)));
        assertFalse(auth.verify("v1", GATEWAY_SIGNATURE, METHOD, PATH, BODY, TIME.minusSeconds(301)));
        assertFalse(auth.verify("v1", GATEWAY_SIGNATURE, METHOD, PATH, BODY, TIME.plusSeconds(301)));
    }

    @Test
    void refusesTamperingAmbiguousHeadersAndUnknownKeys() {
        ServiceSignatures auth = new ServiceSignatures(Map.of("v1", key(17), "v2", key(19)));
        assertFalse(auth.verify(null, GATEWAY_SIGNATURE, METHOD, PATH, BODY, TIME));
        assertFalse(auth.verify("v1", null, METHOD, PATH, BODY, TIME));
        assertFalse(auth.verify("v3", GATEWAY_SIGNATURE, METHOD, PATH, BODY, TIME));
        assertFalse(auth.verify("v2", GATEWAY_SIGNATURE, METHOD, PATH, BODY, TIME));
        assertFalse(auth.verify("v1", GATEWAY_SIGNATURE + "," + GATEWAY_SIGNATURE, METHOD, PATH, BODY, TIME));
        assertFalse(auth.verify("v1", GATEWAY_SIGNATURE, "PUT", PATH, BODY, TIME));
        assertFalse(auth.verify("v1", GATEWAY_SIGNATURE, METHOD, "/internal/other", BODY, TIME));
        assertFalse(auth.verify("v1", GATEWAY_SIGNATURE, METHOD, PATH + "?replacement=1", BODY, TIME));
        assertFalse(auth.verify("v1", GATEWAY_SIGNATURE, METHOD, PATH, Arrays.copyOf(BODY, BODY.length - 1), TIME));
        assertThrows(IllegalArgumentException.class, () -> auth.sign("v1", METHOD, "/admin/unsafe", BODY, TIME));
        assertThrows(IllegalArgumentException.class, () -> new ServiceSignatures(Map.of("v1", "bad")));
    }

    private static String key(int value) {
        byte[] bytes = new byte[32];
        Arrays.fill(bytes, (byte) value);
        return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
    }
}
