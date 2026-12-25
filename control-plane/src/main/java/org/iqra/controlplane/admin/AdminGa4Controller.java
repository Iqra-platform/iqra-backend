package org.iqra.controlplane.admin;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import jakarta.servlet.http.HttpServletRequest;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.time.Instant;
import java.util.concurrent.atomic.AtomicReference;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Profile;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@RestController
@Profile("service")
class AdminGa4Controller {
    private static final Logger log = LoggerFactory.getLogger(AdminGa4Controller.class);
    private static final Duration CACHE_TTL = Duration.ofMinutes(15);

    private record CachedReport(Instant expiresAt, JsonNode payload) {}

    private final ObjectMapper json;
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(4)).build();
    private final String propertyId;
    private final AtomicReference<CachedReport> cache = new AtomicReference<>();

    AdminGa4Controller(ObjectMapper json, @Value("${GA4_PROPERTY_ID:}") String propertyId) {
        this.json = json;
        this.propertyId = propertyId == null ? "" : propertyId.trim();
    }

    @GetMapping("/admin/analytics/ga4")
    ResponseEntity<JsonNode> report(HttpServletRequest request) {
        Object role = request.getAttribute("iqra.admin.role");
        if (!"owner".equals(role) && !"viewer".equals(role)) {
            throw new ResponseStatusException(HttpStatus.FORBIDDEN);
        }
        if (propertyId.isBlank()) {
            return ResponseEntity.noContent().cacheControl(CacheControl.noStore()).build();
        }
        Instant now = Instant.now();
        CachedReport existing = cache.get();
        if (existing != null && existing.expiresAt().isAfter(now)) {
            return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(existing.payload());
        }

        String token = fetchScopedAccessToken();
        if (token == null) {
            log.warn("ga4.token.unavailable propertyId={}", propertyId);
            throw new ResponseStatusException(HttpStatus.BAD_GATEWAY);
        }

        JsonNode summary28 = runReport(token, """
                {"dateRanges":[{"startDate":"28daysAgo","endDate":"today"}],
                 "metrics":[{"name":"activeUsers"},{"name":"newUsers"},{"name":"sessions"},
                            {"name":"engagedSessions"},{"name":"engagementRate"},
                            {"name":"averageSessionDuration"},{"name":"screenPageViews"}]}
                """);
        JsonNode active7 = runReport(token, """
                {"dateRanges":[{"startDate":"7daysAgo","endDate":"today"}],
                 "metrics":[{"name":"activeUsers"}]}
                """);
        JsonNode active1 = runReport(token, """
                {"dateRanges":[{"startDate":"yesterday","endDate":"today"}],
                 "metrics":[{"name":"activeUsers"}]}
                """);
        JsonNode events = runReport(token, """
                {"dateRanges":[{"startDate":"28daysAgo","endDate":"today"}],
                 "dimensions":[{"name":"eventName"}],
                 "metrics":[{"name":"eventCount"}],
                 "limit":8,
                 "orderBys":[{"metric":{"metricName":"eventCount"},"desc":true}]}
                """);
        JsonNode countries = runReport(token, """
                {"dateRanges":[{"startDate":"28daysAgo","endDate":"today"}],
                 "dimensions":[{"name":"country"}],
                 "metrics":[{"name":"activeUsers"}],
                 "limit":8,
                 "orderBys":[{"metric":{"metricName":"activeUsers"},"desc":true}]}
                """);

        if (summary28 == null) {
            throw new ResponseStatusException(HttpStatus.BAD_GATEWAY);
        }

        ObjectNode result = json.createObjectNode();
        result.put("generatedAt", now.toString());
        result.put("propertyId", propertyId);

        ObjectNode summary = result.putObject("summary");
        JsonNode row28 = summary28.path("rows").path(0).path("metricValues");
        summary.put("dau", metricLong(active1, 0));
        summary.put("wau", metricLong(active7, 0));
        summary.put("mau", row28.path(0).path("value").asLong(0));
        summary.put("newUsers28d", row28.path(1).path("value").asLong(0));
        summary.put("sessions28d", row28.path(2).path("value").asLong(0));
        summary.put("engagedSessions28d", row28.path(3).path("value").asLong(0));
        summary.put("engagementRate", row28.path(4).path("value").asDouble(0));
        summary.put("avgSessionSec", row28.path(5).path("value").asDouble(0));
        summary.put("pageViews28d", row28.path(6).path("value").asLong(0));

        ArrayNode topEvents = result.putArray("topEvents");
        if (events != null) {
            for (JsonNode row : events.path("rows")) {
                topEvents.addObject()
                        .put("name", row.path("dimensionValues").path(0).path("value").asText(""))
                        .put("count", row.path("metricValues").path(0).path("value").asLong(0));
            }
        }

        ArrayNode topCountries = result.putArray("topCountries");
        if (countries != null) {
            for (JsonNode row : countries.path("rows")) {
                topCountries.addObject()
                        .put("country", row.path("dimensionValues").path(0).path("value").asText(""))
                        .put("activeUsers", row.path("metricValues").path(0).path("value").asLong(0));
            }
        }

        cache.set(new CachedReport(now.plus(CACHE_TTL), result));
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(result);
    }

    private String fetchScopedAccessToken() {
        try {
            var req = HttpRequest.newBuilder(URI.create(
                    "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token?scopes=https://www.googleapis.com/auth/analytics.readonly"))
                    .timeout(Duration.ofSeconds(2))
                    .header("Metadata-Flavor", "Google")
                    .GET().build();
            var res = http.send(req, HttpResponse.BodyHandlers.ofString());
            if (res.statusCode() != 200) {
                log.warn("ga4.metadata_token.http status={}", res.statusCode());
                return null;
            }
            String token = json.readTree(res.body()).path("access_token").asText("");
            return token.isBlank() ? null : token;
        } catch (Exception e) {
            log.warn("ga4.metadata_token.error type={} msg={}", e.getClass().getSimpleName(), snippet(e.getMessage()));
            return null;
        }
    }

    private JsonNode runReport(String token, String body) {
        try {
            String url = "https://analyticsdata.googleapis.com/v1beta/properties/" + propertyId + ":runReport";
            var req = HttpRequest.newBuilder(URI.create(url))
                    .timeout(Duration.ofSeconds(8))
                    .header("Authorization", "Bearer " + token)
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(body)).build();
            var res = http.send(req, HttpResponse.BodyHandlers.ofString());
            if (res.statusCode() != 200) {
                log.warn("ga4.report.http propertyId={} status={} body={}", propertyId, res.statusCode(), snippet(res.body()));
                return null;
            }
            return json.readTree(res.body());
        } catch (Exception e) {
            log.warn("ga4.report.error propertyId={} type={} msg={}", propertyId, e.getClass().getSimpleName(), snippet(e.getMessage()));
            return null;
        }
    }

    private static long metricLong(JsonNode report, int idx) {
        if (report == null) return 0;
        return report.path("rows").path(0).path("metricValues").path(idx).path("value").asLong(0);
    }

    private static String snippet(String raw) {
        if (raw == null || raw.isBlank()) return "";
        String flat = raw.replace('\n', ' ').replace('\r', ' ').trim();
        return flat.length() > 200 ? flat.substring(0, 200) : flat;
    }
}
