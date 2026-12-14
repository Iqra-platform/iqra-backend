package org.iqra.controlplane.gateway;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.Base64;
import java.util.Map;
import org.iqra.controlplane.security.ServiceSignatures;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

class GatewayClientTest {
    @Test
    void signsTheExactSettingsRequestAndAddsTheServiceAccessHeaders() throws Exception {
        var signer = new ServiceSignatures(Map.of("v1", Base64.getUrlEncoder().encodeToString(new byte[32])));
        Instant now = Instant.parse("2026-12-14T00:00:00Z");
        var http = mock(HttpClient.class);
        var gateway = new GatewayClient(URI.create("https://fixture.example.com"), signer, "fixture-id", "fixture-secret",
                Clock.fixed(now, ZoneOffset.UTC), http);
        byte[] body = "{\"reason\":\"fixture\"}".getBytes(StandardCharsets.UTF_8);
        gateway.send("PUT", "/internal/switches", body);
        var sent = ArgumentCaptor.forClass(HttpRequest.class);
        verify(http).send(sent.capture(), any());
        var request = sent.getValue();
        assertEquals(URI.create("https://fixture.example.com/internal/switches"), request.uri());
        assertEquals(body.length, request.bodyPublisher().orElseThrow().contentLength());
        assertEquals("fixture-id", request.headers().firstValue("CF-Access-Client-Id").orElseThrow());
        assertTrue(signer.verify(request.headers().firstValue("Iqra-Key-Id").orElseThrow(),
                request.headers().firstValue("Iqra-Signature").orElseThrow(),
                request.method(), request.uri().getRawPath(), body, now));
    }
}
