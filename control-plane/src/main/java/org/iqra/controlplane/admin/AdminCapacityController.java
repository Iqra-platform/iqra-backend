package org.iqra.controlplane.admin;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import jakarta.servlet.http.HttpServletRequest;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneOffset;
import java.util.Locale;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicReference;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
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
    private static final Logger log = LoggerFactory.getLogger(AdminCapacityController.class);
    private final JdbcTemplate db;
    private final ObjectMapper json;
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(4)).build();
    private final AtomicReference<Instant> lastRefresh = new AtomicReference<>(Instant.EPOCH);

    private final String neonApiKey;
    private final String neonProjectId;
    private final String cfApiToken;
    private final String cfAccountId;
    private final String gcpMonitoringProjectId;
    private final String gcpDriveProjectId;

    AdminCapacityController(
            JdbcTemplate db,
            ObjectMapper json,
            @Value("${NEON_API_KEY:}") String neonApiKey,
            @Value("${NEON_PROJECT_ID:}") String neonProjectId,
            @Value("${CLOUDFLARE_API_TOKEN:}") String cfApiToken,
            @Value("${CLOUDFLARE_ACCOUNT_ID:}") String cfAccountId,
            @Value("${GCP_MONITORING_PROJECT_ID:iqra-control-plane-dev}") String gcpMonitoringProjectId,
            @Value("${GCP_DRIVE_PROJECT_ID:}") String gcpDriveProjectId) {
        this.db = db;
        this.json = json;
        this.neonApiKey = neonApiKey;
        this.neonProjectId = neonProjectId;
        this.cfApiToken = cfApiToken;
        this.cfAccountId = cfAccountId;
        this.gcpMonitoringProjectId = gcpMonitoringProjectId;
        this.gcpDriveProjectId = gcpDriveProjectId;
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
        NearestTracker nearest = new NearestTracker();

        // 1. Neon Project API (Free plan works with GET /api/v2/projects/{id})
        if (!neonApiKey.isBlank() && !neonProjectId.isBlank()) {
            ObjectNode neon = fetchNeon(neonApiKey, neonProjectId);
            if (neon != null) {
                providers.add(neon);
                nearest.consider("Neon", neon);
            }
        }
        addCost(costs, "Neon PostgreSQL", "Neon PostgreSQL", "$0", "$0", "actual", "Free plan", "مجانية");

        // 2. Cloudflare GraphQL Analytics API (Workers / Durable Objects / Queues)
        if (!cfApiToken.isBlank() && !cfAccountId.isBlank()) {
            ObjectNode workers = fetchCloudflareWorkers(cfApiToken, cfAccountId, now);
            if (workers != null) {
                providers.add(workers);
                nearest.consider("Cloudflare", workers);
            }
            ObjectNode durableObjects = fetchCloudflareDurableObjects(cfApiToken, cfAccountId, now);
            if (durableObjects != null) {
                providers.add(durableObjects);
                nearest.consider("Cloudflare", durableObjects);
            }
            ObjectNode queues = fetchCloudflareQueues(cfApiToken, cfAccountId, now);
            if (queues != null) {
                providers.add(queues);
                nearest.consider("Cloudflare", queues);
            }
            addCost(costs, "Cloudflare (Workers + DO + Queues)", "Cloudflare", "—", "—", "estimated", "From usage", "من الاستهلاك");
        } else {
            addCost(costs, "Cloudflare (Workers + DO + Queues)", "Cloudflare", "—", "—", "none", "Credentials pending", "بانتظار المفاتيح");
        }

        // 3. Google Cloud Monitoring (Cloud Run + optional Drive API project)
        String gcpToken = fetchGcpAccessToken();
        ObjectNode cloudRun = null;
        if (gcpToken != null && !gcpMonitoringProjectId.isBlank()) {
            cloudRun = fetchCloudRunMonitoring(gcpToken, gcpMonitoringProjectId, now);
            if (cloudRun != null) {
                providers.add(cloudRun);
                nearest.consider("Cloud Run", cloudRun);
            }
        }
        if (gcpToken != null && !gcpDriveProjectId.isBlank()) {
            ObjectNode drive = fetchDriveMonitoring(gcpToken, gcpDriveProjectId, now);
            if (drive != null) {
                providers.add(drive);
                nearest.consider("Drive API", drive);
            }
        }

        addCost(costs, "Google Drive API", "Google Drive API", "$0", "$0", "actual", "Non-billable Standard Tier", "فئة غير قابلة للمحاسبة");
        if (cloudRun != null) {
            addCost(costs, "Google Cloud Run", "Google Cloud Run", "—", "—", "estimated", "Cloud Monitoring", "Cloud Monitoring");
        } else {
            addCost(costs, "Google Cloud Run", "Google Cloud Run", "—", "—", "none", "Monitoring API pending", "بانتظار تفعيل Monitoring API");
        }
        addCost(costs, "Domain", "النطاق", "~$0.80", "~$0.80", "estimated", "Fixed manual estimate", "مبلغ ثابت تقديري");

        if (nearest.node != null) snapshot.set("nearestLimit", nearest.node);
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
            if (res.statusCode() != 200) {
                log.warn("capacity.neon.http status={} body={}", res.statusCode(), snippet(res.body()));
                return null;
            }
            JsonNode proj = json.readTree(res.body()).path("project");
            long computeSec = proj.path("compute_time_seconds").asLong(0);
            double cuHours = computeSec / 3600.0;
            double cuPct = pct(cuHours, 100.0);
            long storageBytes = proj.path("synthetic_storage_size").asLong(0);
            double storageMb = storageBytes / (1024.0 * 1024.0);
            double storagePct = pct(storageMb, 512.0);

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
            log.warn("capacity.neon.error type={} msg={}", e.getClass().getSimpleName(), snippet(e.getMessage()));
            return null;
        }
    }

    private ObjectNode fetchCloudflareWorkers(String token, String accountId, Instant now) {
        Instant monthStart = now.atZone(ZoneOffset.UTC).toLocalDate().withDayOfMonth(1).atStartOfDay(ZoneOffset.UTC).toInstant();
        Instant maxStart = now.minus(Duration.ofDays(30));
        Instant dtSince = monthStart.isBefore(maxStart) ? maxStart : monthStart;
        String query = """
                query($account: String!, $dtSince: Time!, $dtUntil: Time!) {
                  viewer { accounts(filter: { accountTag: $account }) {
                    workersInvocationsAdaptive(limit: 100, filter: { datetime_geq: $dtSince, datetime_leq: $dtUntil }) {
                      sum { requests }
                    }
                  }}
                }
                """;
        ObjectNode variables = json.createObjectNode()
                .put("account", accountId)
                .put("dtSince", dtSince.toString())
                .put("dtUntil", now.toString());
        JsonNode groups = queryCloudflare(token, query, variables, "workersInvocationsAdaptive");
        if (groups == null) return null;
        long totalReq = 0;
        for (JsonNode g : groups) totalReq += g.path("sum").path("requests").asLong(0);
        ObjectNode node = json.createObjectNode();
        node.put("id", "workers").put("vendor", "cloudflare").put("name", "Cloudflare Workers")
                .put("planEn", "Workers").put("planAr", "Workers")
                .put("consoleUrl", "https://dash.cloudflare.com/");
        node.putArray("meters").add(meter("Monthly requests", "الطلبات الشهرية", "free", pct(totalReq, 10_000_000.0),
                String.valueOf(totalReq), "10M", "actual", "Cloudflare", "Cloudflare"));
        return node;
    }

    private ObjectNode fetchCloudflareDurableObjects(String token, String accountId, Instant now) {
        LocalDate start = now.atZone(ZoneOffset.UTC).toLocalDate().withDayOfMonth(1);
        String query = """
                query($account: String!, $since: Date!) {
                  viewer { accounts(filter: { accountTag: $account }) {
                    durableObjectsInvocationsAdaptiveGroups(limit: 100, filter: { date_geq: $since }) {
                      sum { requests }
                    }
                  }}
                }
                """;
        ObjectNode variables = json.createObjectNode().put("account", accountId).put("since", start.toString());
        JsonNode groups = queryCloudflare(token, query, variables, "durableObjectsInvocationsAdaptiveGroups");
        if (groups == null) return null;
        long totalReq = 0;
        for (JsonNode g : groups) totalReq += g.path("sum").path("requests").asLong(0);
        ObjectNode node = json.createObjectNode();
        node.put("id", "durable-objects").put("vendor", "cloudflare").put("name", "Cloudflare Durable Objects")
                .put("planEn", "Durable Objects").put("planAr", "Durable Objects")
                .put("consoleUrl", "https://dash.cloudflare.com/");
        node.putArray("meters").add(meter("Monthly requests", "الطلبات الشهرية", "free", pct(totalReq, 1_000_000.0),
                String.valueOf(totalReq), "1M", "actual", "Cloudflare", "Cloudflare"));
        return node;
    }

    private ObjectNode fetchCloudflareQueues(String token, String accountId, Instant now) {
        LocalDate start = now.atZone(ZoneOffset.UTC).toLocalDate().withDayOfMonth(1);
        String query = """
                query($account: String!, $since: Date!) {
                  viewer { accounts(filter: { accountTag: $account }) {
                    queuesMessageOperationsAdaptiveGroups(limit: 100, filter: { date_geq: $since }) {
                      sum { count }
                    }
                  }}
                }
                """;
        ObjectNode variables = json.createObjectNode().put("account", accountId).put("since", start.toString());
        JsonNode groups = queryCloudflare(token, query, variables, "queuesMessageOperationsAdaptiveGroups");
        if (groups == null) return null;
        long totalOps = 0;
        for (JsonNode g : groups) totalOps += g.path("sum").path("count").asLong(0);
        ObjectNode node = json.createObjectNode();
        node.put("id", "queues").put("vendor", "cloudflare").put("name", "Cloudflare Queues")
                .put("planEn", "Queues").put("planAr", "Queues")
                .put("consoleUrl", "https://dash.cloudflare.com/");
        node.putArray("meters").add(meter("Message operations", "عمليات الرسائل", "free", pct(totalOps, 1_000_000.0),
                String.valueOf(totalOps), "1M", "actual", "Cloudflare", "Cloudflare"));
        return node;
    }

    private JsonNode queryCloudflare(String token, String query, ObjectNode variables, String dataset) {
        try {
            ObjectNode payload = json.createObjectNode().put("query", query);
            payload.set("variables", variables);
            var req = HttpRequest.newBuilder(URI.create("https://api.cloudflare.com/client/v4/graphql"))
                    .timeout(Duration.ofSeconds(6))
                    .header("Authorization", "Bearer " + token)
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(payload.toString())).build();
            var res = http.send(req, HttpResponse.BodyHandlers.ofString());
            if (res.statusCode() != 200) {
                log.warn("capacity.cf.http dataset={} status={} body={}", dataset, res.statusCode(), snippet(res.body()));
                return null;
            }
            JsonNode root = json.readTree(res.body());
            if (root.has("errors") && root.path("errors").isArray() && !root.path("errors").isEmpty()) {
                log.warn("capacity.cf.graphql_errors dataset={} errors={}", dataset, snippet(root.path("errors").toString()));
                return null;
            }
            JsonNode groups = root.path("data").path("viewer").path("accounts").path(0).path(dataset);
            if (!groups.isArray()) {
                log.warn("capacity.cf.unexpected_shape dataset={}", dataset);
                return null;
            }
            return groups;
        } catch (Exception e) {
            log.warn("capacity.cf.error dataset={} type={} msg={}", dataset, e.getClass().getSimpleName(), snippet(e.getMessage()));
            return null;
        }
    }

    private String fetchGcpAccessToken() {
        try {
            var req = HttpRequest.newBuilder(URI.create("http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token"))
                    .timeout(Duration.ofSeconds(2))
                    .header("Metadata-Flavor", "Google")
                    .GET().build();
            var res = http.send(req, HttpResponse.BodyHandlers.ofString());
            if (res.statusCode() != 200) {
                log.warn("capacity.gcp_token.http status={}", res.statusCode());
                return null;
            }
            String token = json.readTree(res.body()).path("access_token").asText("");
            return token.isBlank() ? null : token;
        } catch (Exception e) {
            log.warn("capacity.gcp_token.error type={} msg={}", e.getClass().getSimpleName(), snippet(e.getMessage()));
            return null;
        }
    }

    private ObjectNode fetchCloudRunMonitoring(String accessToken, String projectId, Instant now) {
        Instant start = now.atZone(ZoneOffset.UTC).toLocalDate().withDayOfMonth(1).atStartOfDay(ZoneOffset.UTC).toInstant();
        String filter = "metric.type=\"run.googleapis.com/request_count\"";
        Long total = queryMonitoringSum(accessToken, projectId, filter, start, now, "2592000s");
        if (total == null) return null;
        ObjectNode node = json.createObjectNode();
        node.put("id", "cloud-run").put("vendor", "google").put("name", "Google Cloud Run")
                .put("planEn", "Free tier allowance").put("planAr", "الحد المجاني الشهري")
                .put("consoleUrl", "https://console.cloud.google.com/run?project=" + projectId);
        node.putArray("meters").add(meter("Monthly requests", "الطلبات الشهرية", "free", pct(total, 2_000_000.0),
                String.valueOf(total), "2M", "actual", "Cloud Monitoring", "Cloud Monitoring"));
        return node;
    }

    private ObjectNode fetchDriveMonitoring(String accessToken, String projectId, Instant now) {
        Instant start = now.minus(Duration.ofHours(24));
        String filter = "metric.type=\"serviceruntime.googleapis.com/api/request_count\" AND resource.labels.service=\"drive.googleapis.com\"";
        Long total = queryMonitoringSum(accessToken, projectId, filter, start, now, "86400s");
        if (total == null) return null;
        ObjectNode node = json.createObjectNode();
        node.put("id", "drive").put("vendor", "google").put("name", "Google Drive API")
                .put("planEn", "Standard Tier").put("planAr", "الفئة القياسية")
                .put("consoleUrl", "https://console.cloud.google.com/apis/api/drive.googleapis.com/quotas?project=" + projectId);
        node.putArray("meters").add(meter("24h requests", "طلبات آخر 24 ساعة", "rate", pct(total, 1_000_000_000.0),
                String.valueOf(total), "1B/day", "actual", "Cloud Monitoring", "Cloud Monitoring"));
        return node;
    }

    private Long queryMonitoringSum(String accessToken, String projectId, String filter,
                                    Instant start, Instant end, String alignmentPeriod) {
        try {
            String url = "https://monitoring.googleapis.com/v3/projects/" + encode(projectId) + "/timeSeries"
                    + "?filter=" + encode(filter)
                    + "&interval.startTime=" + encode(start.toString())
                    + "&interval.endTime=" + encode(end.toString())
                    + "&aggregation.alignmentPeriod=" + encode(alignmentPeriod)
                    + "&aggregation.perSeriesAligner=ALIGN_SUM"
                    + "&aggregation.crossSeriesReducer=REDUCE_SUM";
            var req = HttpRequest.newBuilder(URI.create(url))
                    .timeout(Duration.ofSeconds(6))
                    .header("Authorization", "Bearer " + accessToken)
                    .header("Accept", "application/json")
                    .GET().build();
            var res = http.send(req, HttpResponse.BodyHandlers.ofString());
            if (res.statusCode() != 200) {
                log.warn("capacity.monitoring.http project={} status={} body={}", projectId, res.statusCode(), snippet(res.body()));
                return null;
            }
            JsonNode series = json.readTree(res.body()).path("timeSeries");
            if (!series.isArray()) return 0L;
            long sum = 0L;
            for (JsonNode s : series) {
                for (JsonNode point : s.path("points")) {
                    JsonNode val = point.path("value");
                    if (val.has("int64Value")) sum += Long.parseLong(val.path("int64Value").asText("0"));
                    else if (val.has("doubleValue")) sum += Math.round(val.path("doubleValue").asDouble(0));
                }
            }
            return sum;
        } catch (Exception e) {
            log.warn("capacity.monitoring.error project={} type={} msg={}", projectId, e.getClass().getSimpleName(), snippet(e.getMessage()));
            return null;
        }
    }

    private static String snippet(String raw) {
        if (raw == null || raw.isBlank()) return "";
        String flat = raw.replace('\n', ' ').replace('\r', ' ').trim();
        return flat.length() > 200 ? flat.substring(0, 200) : flat;
    }

    private final class NearestTracker {
        double maxPct = -1;
        ObjectNode node;

        void consider(String prefix, ObjectNode provider) {
            for (JsonNode m : provider.path("meters")) {
                double p = m.path("pct").asDouble(0);
                if (p > maxPct) {
                    maxPct = p;
                    node = json.createObjectNode()
                            .put("labelEn", prefix + " · " + m.path("labelEn").asText())
                            .put("labelAr", prefix + " · " + m.path("labelAr").asText())
                            .put("pct", p);
                }
            }
        }
    }

    private static double pct(double used, double limit) {
        if (limit <= 0) return 0.0;
        return Math.min(100.0, Math.round((used / limit) * 1000.0) / 10.0);
    }

    private static String encode(String value) {
        return URLEncoder.encode(value, StandardCharsets.UTF_8);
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
