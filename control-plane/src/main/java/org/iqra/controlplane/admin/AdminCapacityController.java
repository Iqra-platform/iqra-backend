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
import java.time.LocalDate;
import java.time.ZoneOffset;
import java.util.Locale;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicReference;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Profile;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;

@RestController
@Profile("service")
class AdminCapacityController {
    private final JdbcTemplate db;
    private final ObjectMapper json;
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(4)).build();
    private final AtomicReference<Instant> lastRefresh = new AtomicReference<>(Instant.EPOCH);

    private final String neonApiKey;
    private final String neonProjectId;
    private final String cfApiToken;
    private final String cfAccountId;

    AdminCapacityController(
            JdbcTemplate db,
            ObjectMapper json,
            @Value("${NEON_API_KEY:}") String neonApiKey,
            @Value("${NEON_PROJECT_ID:}") String neonProjectId,
            @Value("${CLOUDFLARE_API_TOKEN:}") String cfApiToken,
            @Value("${CLOUDFLARE_ACCOUNT_ID:}") String cfAccountId) {
        this.db = db;
        this.json = json;
        this.neonApiKey = neonApiKey;
        this.neonProjectId = neonProjectId;
        this.cfApiToken = cfApiToken;
        this.cfAccountId = cfAccountId;
    }

    @GetMapping("/admin/capacity/latest")
    ResponseEntity<JsonNode> latest(HttpServletRequest request) {
        requireOwnerOrViewer(request);
        var rows = db.query("""
                SELECT payload::text FROM iqra.provider_capacity_snapshots
                ORDER BY generated_at DESC LIMIT 1
                """, (row, index) -> row.getString(1));
        if (rows.isEmpty()) return ResponseEntity.noContent().cacheControl(CacheControl.noStore()).build();
        try {
            return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(json.readTree(rows.getFirst()));
        } catch (java.io.IOException e) {
            throw new ResponseStatusException(HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }

    @PostMapping("/admin/capacity/refresh")
    @Transactional
    ResponseEntity<JsonNode> refresh(HttpServletRequest request) {
        String actor = owner(request);
        Instant now = Instant.now();
        Instant prev = lastRefresh.get();
        if (prev.plusSeconds(60).isAfter(now)) {
            throw new ResponseStatusException(HttpStatus.TOO_MANY_REQUESTS);
        }
        lastRefresh.set(now);

        ObjectNode snapshot = json.createObjectNode();
        snapshot.put("generatedAt", now.toString());
        ArrayNode providers = snapshot.putArray("providers");
        ArrayNode costs = snapshot.putArray("costs");

        double nearestPct = -1;
        ObjectNode nearest = null;

        // 1. Neon Project API (Free plan works with GET /api/v2/projects/{id})
        if (!neonApiKey.isBlank() && !neonProjectId.isBlank()) {
            ObjectNode neon = fetchNeon(neonApiKey, neonProjectId);
            if (neon != null) {
                providers.add(neon);
                for (JsonNode m : neon.path("meters")) {
                    double pct = m.path("pct").asDouble(0);
                    if (pct > nearestPct) {
                        nearestPct = pct;
                        nearest = json.createObjectNode()
                                .put("labelEn", "Neon · " + m.path("labelEn").asText())
                                .put("labelAr", "Neon · " + m.path("labelAr").asText())
                                .put("pct", pct);
                    }
                }
            }
        }
        addCost(costs, "Neon PostgreSQL", "Neon PostgreSQL", "$0", "$0", "actual", "Free plan", "مجانية");

        // 2. Cloudflare GraphQL Analytics API (Workers / Durable Objects / Queues)
        if (!cfApiToken.isBlank() && !cfAccountId.isBlank()) {
            ObjectNode workers = fetchCloudflareWorkers(cfApiToken, cfAccountId, now);
            if (workers != null) {
                providers.add(workers);
                for (JsonNode m : workers.path("meters")) {
                    double pct = m.path("pct").asDouble(0);
                    if (pct > nearestPct) {
                        nearestPct = pct;
                        nearest = json.createObjectNode()
                                .put("labelEn", "Cloudflare · " + m.path("labelEn").asText())
                                .put("labelAr", "Cloudflare · " + m.path("labelAr").asText())
                                .put("pct", pct);
                    }
                }
            }
            addCost(costs, "Cloudflare (Workers + DO + Queues)", "Cloudflare", "—", "—", "estimated", "From usage", "من الاستهلاك");
        } else {
            addCost(costs, "Cloudflare (Workers + DO + Queues)", "Cloudflare", "—", "—", "none", "Credentials pending", "بانتظار المفاتيح");
        }

        // 3. Google Drive API & Cloud Run (Monitoring viewer pending)
        addCost(costs, "Google Drive API", "Google Drive API", "$0", "$0", "actual", "Non-billable Standard Tier", "فئة غير قابلة للمحاسبة");
        addCost(costs, "Google Cloud Run", "Google Cloud Run", "—", "—", "none", "Monitoring viewer pending", "بانتظار صلاحية القراءة");
        addCost(costs, "Domain", "النطاق", "~$0.80", "~$0.80", "estimated", "Fixed manual estimate", "مبلغ ثابت تقديري");

        if (nearest != null) snapshot.set("nearestLimit", nearest);
        if (providers.isEmpty()) {
            return ResponseEntity.noContent().cacheControl(CacheControl.noStore()).build();
        }

        db.update("""
                INSERT INTO iqra.provider_capacity_snapshots(id, generated_at, payload, created_by)
                VALUES (?, CURRENT_TIMESTAMP, ?::jsonb, ?)
                """, UUID.randomUUID(), snapshot.toString(), actor);
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(snapshot);
    }

    private ObjectNode fetchNeon(String apiKey, String projectId) {
        try {
            var req = HttpRequest.newBuilder(URI.create("https://console.neon.tech/api/v2/projects/" + projectId))
                    .timeout(Duration.ofSeconds(6))
                    .header("Authorization", "Bearer " + apiKey)
                    .header("Accept", "application/json")
                    .GET().build();
            var res = http.send(req, HttpResponse.BodyHandlers.ofString());
            if (res.statusCode() != 200) return null;
            JsonNode proj = json.readTree(res.body()).path("project");
            long computeSec = proj.path("compute_time_seconds").asLong(0);
            double cuHours = computeSec / 3600.0;
            double cuPct = Math.min(100.0, Math.round((cuHours / 100.0) * 1000.0) / 10.0);
            long storageBytes = proj.path("synthetic_storage_size").asLong(0);
            double storageMb = storageBytes / (1024.0 * 1024.0);
            double storagePct = Math.min(100.0, Math.round((storageMb / 512.0) * 1000.0) / 10.0);

            ObjectNode node = json.createObjectNode();
            node.put("id", "neon").put("vendor", "neon").put("name", "Neon PostgreSQL")
                    .put("planEn", "Free plan").put("planAr", "الخطة المجانية")
                    .put("consoleUrl", "https://console.neon.tech/");
            ArrayNode meters = node.putArray("meters");
            meters.add(meter("Compute hours", "ساعات الحوسبة", "hard", cuPct,
                    String.format(Locale.ROOT, "%.1f CU-h", cuHours), "100 CU-h", "actual", "Neon API", "Neon API"));
            meters.add(meter("Storage", "التخزين", "hard", storagePct,
                    String.format(Locale.ROOT, "%.0f MB", storageMb), "512 MB", "actual", "Neon API", "Neon API"));
            return node;
        } catch (Exception e) {
            return null;
        }
    }

    private ObjectNode fetchCloudflareWorkers(String token, String accountId, Instant now) {
        try {
            LocalDate start = now.atZone(ZoneOffset.UTC).toLocalDate().withDayOfMonth(1);
            String query = """
                    query($account: String!, $since: Date!) {
                      viewer { accounts(filter: { accountTag: $account }) {
                        workersInvocationsAdaptive(limit: 100, filter: { date_geq: $since }) {
                          sum { requests }
                        }
                      }}
                    }
                    """;
            ObjectNode payload = json.createObjectNode().put("query", query);
            payload.putObject("variables").put("account", accountId).put("since", start.toString());
            var req = HttpRequest.newBuilder(URI.create("https://api.cloudflare.com/client/v4/graphql"))
                    .timeout(Duration.ofSeconds(6))
                    .header("Authorization", "Bearer " + token)
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(payload.toString())).build();
            var res = http.send(req, HttpResponse.BodyHandlers.ofString());
            if (res.statusCode() != 200) return null;
            JsonNode groups = json.readTree(res.body()).path("data").path("viewer").path("accounts").path(0).path("workersInvocationsAdaptive");
            long totalReq = 0;
            for (JsonNode g : groups) totalReq += g.path("sum").path("requests").asLong(0);
            double pct = Math.min(100.0, Math.round((totalReq / 10_000_000.0) * 1000.0) / 10.0);

            ObjectNode node = json.createObjectNode();
            node.put("id", "workers").put("vendor", "cloudflare").put("name", "Cloudflare Workers")
                    .put("planEn", "Workers").put("planAr", "Workers")
                    .put("consoleUrl", "https://dash.cloudflare.com/");
            node.putArray("meters").add(meter("Monthly requests", "الطلبات الشهرية", "free", pct,
                    String.valueOf(totalReq), "10M", "actual", "Cloudflare", "Cloudflare"));
            return node;
        } catch (Exception e) {
            return null;
        }
    }

    private ObjectNode meter(String en, String ar, String kind, double pct, String used, String limit,
                             String source, String srcEn, String srcAr) {
        return json.createObjectNode()
                .put("labelEn", en).put("labelAr", ar).put("limitKind", kind)
                .put("pct", pct).put("usedText", used).put("limitText", limit)
                .put("source", source).put("sourceLabelEn", srcEn).put("sourceLabelAr", srcAr);
    }

    private void addCost(ArrayNode costs, String en, String ar, String mtd, String proj,
                         String kind, String srcEn, String srcAr) {
        costs.add(json.createObjectNode()
                .put("serviceEn", en).put("serviceAr", ar)
                .put("monthToDate", mtd).put("projected", proj)
                .put("sourceKind", kind).put("sourceEn", srcEn).put("sourceAr", srcAr));
    }

    private static void requireOwnerOrViewer(HttpServletRequest request) {
        Object role = request.getAttribute("iqra.admin.role");
        if (!"owner".equals(role) && !"viewer".equals(role)) throw new ResponseStatusException(HttpStatus.FORBIDDEN);
    }

    private static String owner(HttpServletRequest request) {
        if (!"owner".equals(request.getAttribute("iqra.admin.role"))) throw new ResponseStatusException(HttpStatus.FORBIDDEN);
        return (String) request.getAttribute("iqra.admin.email");
    }
}
