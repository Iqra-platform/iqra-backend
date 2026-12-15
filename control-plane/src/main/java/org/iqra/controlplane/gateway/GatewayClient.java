package org.iqra.controlplane.gateway;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Clock;
import java.time.Duration;
import org.iqra.controlplane.security.ServiceSignatures;

public final class GatewayClient {
    private final URI origin;
    private final ServiceSignatures signatures;
    private final HttpClient client;
    private final Clock clock;
    private final String accessId;
    private final String accessSecret;

    public GatewayClient(String origin, ServiceSignatures signatures, String accessId, String accessSecret) {
        this(URI.create(origin), signatures, accessId, accessSecret, Clock.systemUTC(),
                HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(3))
                        .followRedirects(HttpClient.Redirect.NEVER).build());
    }

    GatewayClient(URI origin, ServiceSignatures signatures, String accessId, String accessSecret,
                  Clock clock, HttpClient client) {
        if (!"https".equals(origin.getScheme()) || origin.getHost() == null || origin.getRawUserInfo() != null
                || origin.getRawQuery() != null || origin.getRawFragment() != null
                || !(origin.getRawPath().isEmpty() || origin.getRawPath().equals("/"))) {
            throw new IllegalArgumentException("Expected a Gateway HTTPS origin");
        }
        if (accessId.isBlank() != accessSecret.isBlank()) {
            throw new IllegalArgumentException("Configure both Gateway Access service credentials");
        }
        this.origin = origin;
        this.signatures = signatures;
        this.accessId = accessId;
        this.accessSecret = accessSecret;
        this.clock = clock;
        this.client = client;
    }

    public HttpResponse<byte[]> send(String method, String path, byte[] body)
            throws java.io.IOException, InterruptedException {
        if (!path.matches("/internal/(switches|checkpoint|readers/[A-Za-z0-9_-]{22}(/[A-Za-z0-9_/-]+)?)")) {
            throw new IllegalArgumentException("Unsupported Gateway control path");
        }
        byte[] payload = body.clone();
        var request = HttpRequest.newBuilder(origin.resolve(path)).timeout(Duration.ofSeconds(10))
                .header("Iqra-Key-Id", "v1")
                .header("Iqra-Signature", signatures.sign("v1", method, path, payload, clock.instant()))
                .header("Accept", "application/json");
        if (!accessId.isBlank()) {
            request.header("CF-Access-Client-Id", accessId).header("CF-Access-Client-Secret", accessSecret);
        }
        if (payload.length > 0) request.header("Content-Type", "application/json");
        return client.send(request.method(method, payload.length == 0
                ? HttpRequest.BodyPublishers.noBody() : HttpRequest.BodyPublishers.ofByteArray(payload)).build(),
                HttpResponse.BodyHandlers.ofByteArray());
    }
}
