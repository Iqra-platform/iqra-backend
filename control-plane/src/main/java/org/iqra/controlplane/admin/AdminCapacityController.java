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
    private static final double ONE_TIB_BYTES = 1_099_511_627_776.0;

    private final JdbcTemplate db;
    private final ObjectMapper json;
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(4)).build();
    private final AtomicReference<Instant> lastRefresh = new AtomicReference<>(Instant.EPOCH);

    private final String neonApiKey;
    private final String neonProjectId;
    private final String cfApiToken;
    private final String cfAccountId;
    private final String cfPlan;
    private final String gcpMonitoringProjectId;
    private final String gcpDriveProjectId;

    AdminCapacityController(
            JdbcTemplate db,
            ObjectMapper json,
            @Value("${NEON_API_KEY:}") String neonApiKey,
            @Value("${NEON_PROJECT_ID:}") String neonProjectId,
            @Value("${CLOUDFLARE_API_TOKEN:}") String cfApiToken,
            @Value("${CLOUDFLARE_ACCOUNT_ID:}") String cfAccountId,
            @Value("${CLOUDFLARE_PLAN:free}") String cfPlan,
            @Value("${GCP_MONITORING_PROJECT_ID:iqra-control-plane-dev}") String gcpMonitoringProjectId,
            @Value("${GCP_DRIVE_PROJECT_ID:}") String gcpDriveProjectId) {
        this.db = db;
        this.json = json;
        this.neonApiKey = neonApiKey;
        this.neonProjectId = neonProjectId;
        this.cfApiToken = cfApiToken;
        this.cfAccountId = cfAccountId;
        this.cfPlan = cfPlan == null ? "free" : cfPlan.trim().toLowerCase(Locale.ROOT);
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
            JsonNode payload = json.readTree(rows.getFirst());
            if (payload.path("schemaVersion").asInt(0) < 2) {
                return ResponseEntity.noContent().cacheControl(CacheControl.noStore()).build();
            }
            return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(payload);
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

        boolean cfPaid = "paid".equals(cfPlan);
        ObjectNode snapshot = json.createObjectNode();
        snapshot.put("schemaVersion", 2);
        snapshot.put("generatedAt", now.toString());
        ArrayNode providers = snapshot.putArray("providers");
        ArrayNode costs = snapshot.putArray("costs");
        NearestTracker nearest = new NearestTracker();

        // 1. Google Drive API (governor_daily + optional Cloud Monitoring 24h call count)
        String gcpToken = fetchGcpAccessToken();
        Long driveCalls24h = null;
        if (gcpToken != null && !gcpDriveProjectId.isBlank()) {
            driveCalls24h = fetchDriveMonitoringCalls(gcpToken, gcpDriveProjectId, now);
        }
        ObjectNode drive = fetchDriveCard(driveCalls24h, gcpDriveProjectId);
        if (drive != null) {
            providers.add(drive);
            nearest.consider("Drive API", drive);
        }
        addCost(costs, "Google Drive API", "Google Drive API", "$0", "$0", "actual", "Standard Tier (non-billable)", "الفئة القياسية (غير قابلة للمحاسبة)");

        // 2. Cloudflare GraphQL Analytics API (Workers / Durable Objects / Queues)
        if (!cfApiToken.isBlank() && !cfAccountId.isBlank()) {
            ObjectNode workers = fetchCloudflareWorkers(cfApiToken, cfAccountId, now, cfPaid);
            if (workers != null) {
                providers.add(workers);
                nearest.consider("Cloudflare", workers);
            }
            ObjectNode durableObjects = fetchCloudflareDurableObjects(cfApiToken, cfAccountId, now, cfPaid);
            if (durableObjects != null) {
                providers.add(durableObjects);
                nearest.consider("Cloudflare", durableObjects);
            }
            ObjectNode queues = fetchCloudflareQueues(cfApiToken, cfAccountId, now);
            if (queues != null) {
                providers.add(queues);
                nearest.consider("Cloudflare", queues);
            }
            if (cfPaid) {
                addCost(costs, "Cloudflare (Workers + DO)", "Cloudflare (Workers + DO)", "—", "—", "estimated", "Workers Paid ($5 base)", "باقة Workers المدفوعة ($5 أساس)");
            } else {
                addCost(costs, "Cloudflare (Workers + DO)", "Cloudflare (Workers + DO)", "$0", "$0", "actual", "Free plan (hard limits)", "الخطة المجانية (حدود صارمة)");
            }
        } else {
            addCost(costs, "Cloudflare (Workers + DO)", "Cloudflare (Workers + DO)", "—", "—", "none", "Credentials pending", "بانتظار المفاتيح");
        }

        // 3. Google Cloud Run (Cloud Monitoring)
        ObjectNode cloudRun = null;
        if (gcpToken != null && !gcpMonitoringProjectId.isBlank()) {
            cloudRun = fetchCloudRunMonitoring(gcpToken, gcpMonitoringProjectId, now);
            if (cloudRun != null) {
                providers.add(cloudRun);
                nearest.consider("Cloud Run", cloudRun);
            }
        }
        if (cloudRun != null) {
            boolean withinFree = cloudRun.path("_withinFree").asBoolean(true);
            cloudRun.remove("_withinFree");
            if (withinFree) {
                addCost(costs, "Google Cloud Run", "Google Cloud Run", "$0", "$0", "actual", "Always Free (Cloud Monitoring)", "الحصة المجانية (Cloud Monitoring)");
            } else {
                addCost(costs, "Google Cloud Run", "Google Cloud Run", "—", "—", "estimated", "Over Always Free (Cloud Monitoring)", "فوق الحصة المجانية (Cloud Monitoring)");
            }
        } else {
            addCost(costs, "Google Cloud Run", "Google Cloud Run", "—", "—", "none", "Monitoring API pending", "بانتظار تفعيل Monitoring API");
        }

        // 4. Neon PostgreSQL (Free plan: 100 CU-h/month, 1 GB storage)
        if (!neonApiKey.isBlank() && !neonProjectId.isBlank()) {
            ObjectNode neon = fetchNeon(neonApiKey, neonProjectId);
            if (neon != null) {
                providers.add(neon);
                nearest.consider("Neon", neon);
            }
        }
        addCost(costs, "Neon PostgreSQL", "Neon PostgreSQL", "$0", "$0", "actual", "Free plan (hard limits)", "الخطة المجانية (حدود صارمة)");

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

    private ObjectNode fetchDriveCard(Long apiCalls24h, String driveProjectId) {
        try {
            var rows = db.query("""
                    SELECT COALESCE(SUM(drive_units), 0),
                           COALESCE(SUM(egress_bytes), 0),
                           COALESCE(MAX(peak_units_per_min), 0),
                           COALESCE(SUM(defer_minutes), 0),
                           COALESCE(SUM(essential_minutes), 0)
                    FROM iqra.governor_daily
                    WHERE day = CURRENT_DATE
                    """, (rs, i) -> new long[] {
                rs.getLong(1), rs.getLong(2), rs.getLong(3), rs.getLong(4), rs.getLong(5)
            });
            long[] stats = rows.isEmpty() ? new long[5] : rows.getFirst();
            long unitsToday = stats[0];
            long egressBytes = stats[1];
            long peakPerMin = stats[2];
            long deferMinutes = stats[3];
            long essentialMinutes = stats[4];

            ObjectNode node = json.createObjectNode();
            node.put("id", "drive").put("vendor", "google").put("name", "Google Drive API")
                    .put("planEn", "Standard Tier · Free").put("planAr", "الفئة القياسية · مجانية")
                    .put("consoleUrl", driveProjectId.isBlank()
                            ? "https://console.cloud.google.com/apis/api/drive.googleapis.com/quotas"
                            : "https://console.cloud.google.com/apis/api/drive.googleapis.com/quotas?project=" + driveProjectId);

            ArrayNode meters = node.putArray("meters");
            meters.add(meter("Peak units / min", "ذروة الوحدات / دقيقة", "rate", pct(peakPerMin, 1_000_000.0),
                    formatCount(peakPerMin), "1,000,000/min", "measured", "Gateway governor", "منظّم البوابة"));
            meters.add(meter("Daily egress (downloads)", "نقل البيانات اليومي (التنزيلات)", "hard", pct(egressBytes, ONE_TIB_BYTES),
                    formatBytes(egressBytes), "1 TiB/day", "measured", "Gateway governor", "منظّم البوابة"));

            StringBuilder noteEn = new StringBuilder();
            StringBuilder noteAr = new StringBuilder();
            noteEn.append("Today: ").append(formatCount(unitsToday)).append(" units · Per-user cap: 10,000/min");
            noteAr.append("اليوم: ").append(formatCount(unitsToday)).append(" وحدة · حد المستخدم: 10,000/دقيقة");
            if (deferMinutes > 0 || essentialMinutes > 0) {
                noteEn.append(" · Defer ").append(deferMinutes).append("m / Essential ").append(essentialMinutes).append("m");
                noteAr.append(" · تأجيل ").append(deferMinutes).append(" د / أساسي فقط ").append(essentialMinutes).append(" د");
            }
            if (apiCalls24h != null) {
                noteEn.append(" · 24h Drive calls: ").append(formatCount(apiCalls24h));
                noteAr.append(" · طلبات Drive (24 ساعة): ").append(formatCount(apiCalls24h));
            }
            node.put("noteEn", noteEn.toString()).put("noteAr", noteAr.toString());
            return node;
        } catch (Exception e) {
            log.warn("capacity.drive.error type={} msg={}", e.getClass().getSimpleName(), snippet(e.getMessage()));
            return null;
        }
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
            long storageBytes = proj.path("synthetic_storage_size").asLong(0);
            double storageMb = storageBytes / (1024.0 * 1024.0);
            long egressBytes = proj.path("data_transfer_bytes").asLong(0);
            long activeSec = proj.path("active_time_seconds").asLong(0);

            ObjectNode node = json.createObjectNode();
            node.put("id", "neon").put("vendor", "neon").put("name", "Neon PostgreSQL")
                    .put("planEn", "Free plan (scale-to-zero)").put("planAr", "الخطة المجانية (إيقاف تلقائي)")
                    .put("consoleUrl", "https://console.neon.tech/");
            ArrayNode meters = node.putArray("meters");
            meters.add(meter("Compute hours", "ساعات الحوسبة", "hard", pct(cuHours, 100.0),
                    String.format(Locale.ROOT, "%.1f CU-h", cuHours), "100 CU-h/mo", "actual", "Neon API", "Neon API"));
            meters.add(meter("Storage", "التخزين", "hard", pct(storageMb, 1024.0),
                    String.format(Locale.ROOT, "%.0f MB", storageMb), "1 GB", "actual", "Neon API", "Neon API"));
            if (egressBytes > 0) {
                meters.add(meter("Egress transfer", "نقل البيانات الصادر", "hard", pct(egressBytes, 5.0 * 1024 * 1024 * 1024),
                        formatBytes(egressBytes), "5 GB/mo", "actual", "Neon API", "Neon API"));
            }
            if (activeSec > 0) {
                double activeHours = activeSec / 3600.0;
                node.put("noteEn", String.format(Locale.ROOT, "Active compute time: %.1f h · Limits suspend compute without deleting data.", activeHours))
                        .put("noteAr", String.format(Locale.ROOT, "زمن التشغيل النشط: %.1f ساعة · عند بلوغ الحد تتوقف الحوسبة مؤقتًا دون حذف البيانات.", activeHours));
            }
            return node;
        } catch (Exception e) {
            log.warn("capacity.neon.error type={} msg={}", e.getClass().getSimpleName(), snippet(e.getMessage()));
            return null;
        }
    }

    private ObjectNode fetchCloudflareWorkers(String token, String accountId, Instant now, boolean paid) {
        Instant windowStart = paid
                ? clamp30d(now.atZone(ZoneOffset.UTC).toLocalDate().withDayOfMonth(1).atStartOfDay(ZoneOffset.UTC).toInstant(), now)
                : now.atZone(ZoneOffset.UTC).toLocalDate().atStartOfDay(ZoneOffset.UTC).toInstant();
        String query = """
                query($account: String!, $dtSince: Time!, $dtUntil: Time!) {
                  viewer { accounts(filter: { accountTag: $account }) {
                    workersInvocationsAdaptive(limit: 100, filter: { datetime_geq: $dtSince, datetime_leq: $dtUntil }) {
                      sum { requests errors }
                      quantiles { cpuTimeP99 }
                    }
                  }}
                }
                """;
        ObjectNode variables = json.createObjectNode()
                .put("account", accountId)
                .put("dtSince", windowStart.toString())
                .put("dtUntil", now.toString());
        JsonNode groups = queryCloudflare(token, query, variables, "workersInvocationsAdaptive");
        if (groups == null) return null;
        long totalReq = 0;
        long totalErr = 0;
        long maxCpuP99Us = 0;
        for (JsonNode g : groups) {
            totalReq += g.path("sum").path("requests").asLong(0);
            totalErr += g.path("sum").path("errors").asLong(0);
            long p99 = g.path("quantiles").path("cpuTimeP99").asLong(0);
            if (p99 > maxCpuP99Us) maxCpuP99Us = p99;
        }
        double limit = paid ? 10_000_000.0 : 100_000.0;
        String limitText = paid ? "10M/mo" : "100,000/day";
        ObjectNode node = json.createObjectNode();
        node.put("id", "workers").put("vendor", "cloudflare").put("name", "Cloudflare Workers")
                .put("planEn", paid ? "Workers Paid" : "Workers Free · 100k/day (~3M/mo)")
                .put("planAr", paid ? "Workers المدفوعة" : "Workers المجانية · 100 ألف/يوم (~3 مليون/شهر)")
                .put("consoleUrl", "https://dash.cloudflare.com/");
        node.putArray("meters").add(meter(
                paid ? "Monthly requests" : "Today's requests (UTC)",
                paid ? "الطلبات الشهرية" : "طلبات اليوم (UTC)",
                paid ? "free" : "hard",
                pct(totalReq, limit),
                formatCount(totalReq),
                limitText,
                "actual", "Cloudflare", "Cloudflare"));
        double errPct = totalReq > 0 ? (totalErr * 100.0 / totalReq) : 0.0;
        double cpuMs = maxCpuP99Us / 1000.0;
        node.put("noteEn", String.format(Locale.ROOT, "Errors: %d (%.2f%%) · CPU p99: %.1f ms", totalErr, errPct, cpuMs))
                .put("noteAr", String.format(Locale.ROOT, "الأخطاء: %d (%.2f%%) · زمن CPU p99: %.1f مللي ثانية", totalErr, errPct, cpuMs));
        return node;
    }

    private ObjectNode fetchCloudflareDurableObjects(String token, String accountId, Instant now, boolean paid) {
        LocalDate start = paid
                ? now.atZone(ZoneOffset.UTC).toLocalDate().withDayOfMonth(1)
                : now.atZone(ZoneOffset.UTC).toLocalDate();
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
        double limit = paid ? 1_000_000.0 : 100_000.0;
        String limitText = paid ? "1M/mo" : "100,000/day";
        ObjectNode node = json.createObjectNode();
        node.put("id", "durable-objects").put("vendor", "cloudflare").put("name", "Cloudflare Durable Objects")
                .put("planEn", paid ? "Workers Paid" : "Workers Free · 100k/day (~3M/mo)")
                .put("planAr", paid ? "Workers المدفوعة" : "Workers المجانية · 100 ألف/يوم (~3 مليون/شهر)")
                .put("consoleUrl", "https://dash.cloudflare.com/");
        node.putArray("meters").add(meter(
                paid ? "Monthly requests" : "Today's requests (UTC)",
                paid ? "الطلبات الشهرية" : "طلبات اليوم (UTC)",
                paid ? "free" : "hard",
                pct(totalReq, limit),
                formatCount(totalReq),
                limitText,
                "actual", "Cloudflare", "Cloudflare"));
        node.put("noteEn", paid ? "Includes 1M req/mo then $0.15/M · 400k GB-s duration." : "Free plan hard cap: 100,000 req/day (~3M/mo) · 13,000 GB-s/day.")
                .put("noteAr", paid ? "تشمل 1 مليون طلب/شهر ثم $0.15 لكل مليون · و400 ألف GB-s." : "حد الخطة المجانية الصارم: 100,000 طلب/يوم (~3 مليون/شهر) · 13,000 GB-s/يوم.");
        return node;
    }

    private ObjectNode fetchCloudflareQueues(String token, String accountId, Instant now) {
        LocalDate start = now.atZone(ZoneOffset.UTC).toLocalDate().withDayOfMonth(1);
        String opsQuery = """
                query($account: String!, $since: Date!) {
                  viewer { accounts(filter: { accountTag: $account }) {
                    queueMessageOperationsAdaptiveGroups(limit: 100, filter: { date_geq: $since }) {
                      sum { billableOperations }
                    }
                  }}
                }
                """;
        ObjectNode variables = json.createObjectNode().put("account", accountId).put("since", start.toString());
        JsonNode ops = queryCloudflare(token, opsQuery, variables, "queueMessageOperationsAdaptiveGroups");
        if (ops == null || ops.isEmpty()) return null;
        long totalOps = 0;
        for (JsonNode g : ops) totalOps += g.path("sum").path("billableOperations").asLong(0);

        String backlogQuery = """
                query($account: String!, $since: Date!) {
                  viewer { accounts(filter: { accountTag: $account }) {
                    queueBacklogAdaptiveGroups(limit: 20, filter: { date_geq: $since }) {
                      avg { messages }
                    }
                  }}
                }
                """;
        JsonNode backlog = queryCloudflare(token, backlogQuery, variables, "queueBacklogAdaptiveGroups");
        double avgBacklog = 0;
        if (backlog != null && !backlog.isEmpty()) {
            for (JsonNode g : backlog) avgBacklog = Math.max(avgBacklog, g.path("avg").path("messages").asDouble(0));
        }

        ObjectNode node = json.createObjectNode();
        node.put("id", "queues").put("vendor", "cloudflare").put("name", "Cloudflare Queues")
                .put("planEn", "Queues").put("planAr", "Queues")
                .put("consoleUrl", "https://dash.cloudflare.com/");
        node.putArray("meters").add(meter("Message operations", "عمليات الرسائل", "free", pct(totalOps, 1_000_000.0),
                formatCount(totalOps), "1M/mo", "actual", "Cloudflare", "Cloudflare"));
        if (avgBacklog > 0) {
            node.put("noteEn", String.format(Locale.ROOT, "Peak avg backlog: %.0f messages", avgBacklog))
                    .put("noteAr", String.format(Locale.ROOT, "أعلى متوسط تراكم: %.0f رسالة", avgBacklog));
        }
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
        Long requests = queryMonitoringSum(accessToken, projectId,
                "metric.type=\"run.googleapis.com/request_count\"", start, now, "2592000s");
        Long vcpuSec = queryMonitoringSum(accessToken, projectId,
                "metric.type=\"run.googleapis.com/container/billable_instance_time\"", start, now, "2592000s");
        if (requests == null && vcpuSec == null) return null;

        long reqVal = requests == null ? 0 : requests;
        long vcpuVal = vcpuSec == null ? 0 : vcpuSec;
        ObjectNode node = json.createObjectNode();
        node.put("id", "cloud-run").put("vendor", "google").put("name", "Google Cloud Run")
                .put("planEn", "Always Free allowance").put("planAr", "الحصة المجانية الدائمة")
                .put("consoleUrl", "https://console.cloud.google.com/run?project=" + projectId);
        ArrayNode meters = node.putArray("meters");
        meters.add(meter("Monthly requests", "الطلبات الشهرية", "free", pct(reqVal, 2_000_000.0),
                formatCount(reqVal), "2M/mo", "actual", "Cloud Monitoring", "Cloud Monitoring"));
        if (vcpuSec != null) {
            meters.add(meter("Billable instance time", "زمن التشغيل القابل للفوترة", "free", pct(vcpuVal, 180_000.0),
                    formatCount(vcpuVal) + " s", "180,000 vCPU-s/mo", "actual", "Cloud Monitoring", "Cloud Monitoring"));
        }
        node.put("_withinFree", reqVal < 2_000_000L && vcpuVal < 180_000L);
        return node;
    }

    private Long fetchDriveMonitoringCalls(String accessToken, String projectId, Instant now) {
        Instant start = now.minus(Duration.ofHours(24));
        String filter = "metric.type=\"serviceruntime.googleapis.com/api/request_count\" AND resource.labels.service=\"drive.googleapis.com\"";
        return queryMonitoringSum(accessToken, projectId, filter, start, now, "86400s");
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

    private static Instant clamp30d(Instant start, Instant now) {
        Instant maxStart = now.minus(Duration.ofDays(30));
        return start.isBefore(maxStart) ? maxStart : start;
    }

    private static String formatCount(long value) {
        if (value >= 1_000_000) return String.format(Locale.ROOT, "%.2fM", value / 1_000_000.0);
        if (value >= 10_000) return String.format(Locale.ROOT, "%.1fK", value / 1_000.0);
        return String.format(Locale.ROOT, "%,d", value);
    }

    private static String formatBytes(long bytes) {
        if (bytes >= 1024L * 1024 * 1024) return String.format(Locale.ROOT, "%.2f GiB", bytes / (1024.0 * 1024 * 1024));
        if (bytes >= 1024L * 1024) return String.format(Locale.ROOT, "%.1f MiB", bytes / (1024.0 * 1024));
        if (bytes >= 1024L) return String.format(Locale.ROOT, "%.1f KiB", bytes / 1024.0);
        return bytes + " B";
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
