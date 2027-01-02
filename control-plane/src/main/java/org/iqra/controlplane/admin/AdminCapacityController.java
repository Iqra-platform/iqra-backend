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
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicReference;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Profile;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;

@RestController
@Profile("service")
class AdminCapacityController {
    private static final Logger log = LoggerFactory.getLogger(AdminCapacityController.class);
    private static final double ONE_TIB_BYTES = 1_099_511_627_776.0;
    private static final double DO_DEFAULT_MEMORY_GB = 0.125; // 128 MB default DO memory footprint
    private static final int SCHEMA_VERSION = 3;

    private static final ExecutorService IO_POOL = Executors.newVirtualThreadPerTaskExecutor();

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

    record WorkerScriptStat(String scriptName, long requests, long errors, double errorRatePct, double cpuP50Ms, double cpuP99Ms) {}
    record DailyRequestPoint(String date, long requests, long errors) {}
    record GovernorDayPoint(String date, long driveUnits, long egressBytes, long peakUnitsPerMin, long deferMinutes, long essentialMinutes) {}

    record DriveStats(long unitsToday, long egressBytes, long peakPerMin, long deferMinutes, long essentialMinutes, List<GovernorDayPoint> trend7d) {}
    record DriveMonitoringHealth(Long calls24h, Long err4xx24h, Long err5xx24h, Double latencyP95Ms) {}
    record PipelineHealth(long deadLetters24h, long deadLetters7d, String topReasonCode, String latestAt) {}
    record WorkersResult(ObjectNode card, long totalReq, long totalErr, double maxCpuP99Ms, List<WorkerScriptStat> byScript, List<DailyRequestPoint> trend7d) {}
    record DurableObjectsResult(ObjectNode card, long totalReq, long totalErr, Long rowsWritten, Long rowsRead, Double durationGbSec, Long storedBytes, List<DailyRequestPoint> trend7d) {}
    record CloudRunHealth(long req24h, long err4xx24h, long err5xx24h, Double latencyP50Ms, Double latencyP95Ms, Double coldStartP95Ms, Double memoryPeakPct, Double cpuP95Pct, Long peakInstances) {}
    record CloudRunResult(ObjectNode card, boolean withinFree, CloudRunHealth health) {}
    record NeonResult(ObjectNode card, long writtenBytes, Integer endpointsActive, Integer endpointsTotal) {}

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
            if (payload.path("schemaVersion").asInt(0) < SCHEMA_VERSION) {
                return ResponseEntity.noContent().cacheControl(CacheControl.noStore()).build();
            }
            return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(payload);
        } catch (java.io.IOException e) {
            throw new ResponseStatusException(HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }

    @PostMapping("/admin/capacity/refresh")
    ResponseEntity<JsonNode> refresh(HttpServletRequest request) {
        String actor = owner(request);
        Instant now = Instant.now();
        Instant prev = lastRefresh.get();
        if (prev.plusSeconds(60).isAfter(now)) {
            throw new ResponseStatusException(HttpStatus.TOO_MANY_REQUESTS);
        }
        lastRefresh.set(now);

        boolean cfPaid = "paid".equals(cfPlan);
        LocalDate todayUtc = now.atZone(ZoneOffset.UTC).toLocalDate();
        int dayOfMonth = todayUtc.getDayOfMonth();
        int daysInMonth = todayUtc.lengthOfMonth();

        // Fetch local DB stats + GCP metadata token concurrently first
        CompletableFuture<DriveStats> driveDbFut = CompletableFuture.supplyAsync(this::fetchDriveStats, IO_POOL);
        CompletableFuture<PipelineHealth> pipelineFut = CompletableFuture.supplyAsync(this::fetchPipelineHealth, IO_POOL);
        CompletableFuture<String> gcpTokenFut = CompletableFuture.supplyAsync(this::fetchGcpAccessToken, IO_POOL);

        // Start Cloudflare & Neon calls immediately in parallel with GCP token lookup
        boolean hasCf = !cfApiToken.isBlank() && !cfAccountId.isBlank();
        CompletableFuture<WorkersResult> workersFut = hasCf
                ? CompletableFuture.supplyAsync(() -> fetchCloudflareWorkers(cfApiToken, cfAccountId, now, cfPaid, dayOfMonth), IO_POOL)
                : CompletableFuture.completedFuture(null);
        CompletableFuture<DurableObjectsResult> doFut = hasCf
                ? CompletableFuture.supplyAsync(() -> fetchCloudflareDurableObjects(cfApiToken, cfAccountId, now, cfPaid, dayOfMonth), IO_POOL)
                : CompletableFuture.completedFuture(null);
        CompletableFuture<ObjectNode> queuesFut = hasCf
                ? CompletableFuture.supplyAsync(() -> fetchCloudflareQueues(cfApiToken, cfAccountId, now, dayOfMonth), IO_POOL)
                : CompletableFuture.completedFuture(null);
        CompletableFuture<NeonResult> neonFut = (!neonApiKey.isBlank() && !neonProjectId.isBlank())
                ? CompletableFuture.supplyAsync(() -> fetchNeon(neonApiKey, neonProjectId, dayOfMonth), IO_POOL)
                : CompletableFuture.completedFuture(null);

        // Once GCP token is ready, fan out Cloud Run & Drive Monitoring calls in parallel
        String gcpToken = gcpTokenFut.join();
        CompletableFuture<CloudRunResult> cloudRunFut = (gcpToken != null && !gcpMonitoringProjectId.isBlank())
                ? CompletableFuture.supplyAsync(() -> fetchCloudRunMonitoring(gcpToken, gcpMonitoringProjectId, now, dayOfMonth), IO_POOL)
                : CompletableFuture.completedFuture(null);
        CompletableFuture<DriveMonitoringHealth> driveMonFut = (gcpToken != null && !gcpDriveProjectId.isBlank())
                ? CompletableFuture.supplyAsync(() -> fetchDriveMonitoringHealth(gcpToken, gcpDriveProjectId, now), IO_POOL)
                : CompletableFuture.completedFuture(null);

        CompletableFuture.allOf(driveDbFut, pipelineFut, workersFut, doFut, queuesFut, neonFut, cloudRunFut, driveMonFut).join();

        DriveStats driveStats = driveDbFut.join();
        DriveMonitoringHealth driveMon = driveMonFut.join();
        PipelineHealth pipeline = pipelineFut.join();
        WorkersResult workers = workersFut.join();
        DurableObjectsResult durableObjects = doFut.join();
        ObjectNode queues = queuesFut.join();
        CloudRunResult cloudRun = cloudRunFut.join();
        NeonResult neon = neonFut.join();

        ObjectNode snapshot = json.createObjectNode();
        snapshot.put("schemaVersion", SCHEMA_VERSION);
        snapshot.put("generatedAt", now.toString());
        ArrayNode providers = snapshot.putArray("providers");
        ArrayNode costs = snapshot.putArray("costs");
        NearestTracker nearest = new NearestTracker();

        // 1. Google Drive API
        ObjectNode driveCard = buildDriveCard(driveStats, driveMon, gcpDriveProjectId);
        if (driveCard != null) {
            providers.add(driveCard);
            nearest.consider("Drive API", driveCard);
        }
        addCost(costs, "Google Drive API", "Google Drive API", "$0", "$0", "actual",
                "Standard Tier (non-billable)", "الفئة القياسية (غير قابلة للمحاسبة)");

        // 2. Cloudflare Workers / DO / Queues
        if (hasCf) {
            if (workers != null && workers.card != null) {
                providers.add(workers.card);
                nearest.consider("Cloudflare", workers.card);
            }
            if (durableObjects != null && durableObjects.card != null) {
                providers.add(durableObjects.card);
                nearest.consider("Cloudflare", durableObjects.card);
            }
            if (queues != null) {
                providers.add(queues);
                nearest.consider("Cloudflare", queues);
            }
            if (cfPaid) {
                addCost(costs, "Cloudflare (Workers + DO)", "Cloudflare (Workers + DO)", "—", "—", "estimated",
                        "Workers Paid ($5 base)", "باقة Workers المدفوعة ($5 أساس)");
            } else {
                addCost(costs, "Cloudflare (Workers + DO)", "Cloudflare (Workers + DO)", "$0", "$0", "actual",
                        "Free plan (hard limits)", "الخطة المجانية (حدود صارمة)");
            }
        } else {
            addCost(costs, "Cloudflare (Workers + DO)", "Cloudflare (Workers + DO)", "—", "—", "none",
                    "Credentials pending", "بانتظار المفاتيح");
        }

        // 3. Google Cloud Run
        if (cloudRun != null && cloudRun.card != null) {
            providers.add(cloudRun.card);
            nearest.consider("Cloud Run", cloudRun.card);
            if (cloudRun.withinFree) {
                addCost(costs, "Google Cloud Run", "Google Cloud Run", "$0", "$0", "actual",
                        "Always Free (Cloud Monitoring)", "الحصة المجانية (Cloud Monitoring)");
            } else {
                addCost(costs, "Google Cloud Run", "Google Cloud Run", "—", "—", "estimated",
                        "Over Always Free (Cloud Monitoring)", "فوق الحصة المجانية (Cloud Monitoring)");
            }
        } else {
            addCost(costs, "Google Cloud Run", "Google Cloud Run", "—", "—", "none",
                    "Monitoring API pending", "بانتظار تفعيل Monitoring API");
        }

        // 4. Neon PostgreSQL
        if (neon != null && neon.card != null) {
            providers.add(neon.card);
            nearest.consider("Neon", neon.card);
        }
        addCost(costs, "Neon PostgreSQL", "Neon PostgreSQL", "$0", "$0", "actual",
                "Free plan (hard limits)", "الخطة المجانية (حدود صارمة)");

        // 5. Health & Alerts
        ObjectNode health = buildHealthNode(workers, durableObjects, cloudRun, driveStats, driveMon, neon, pipeline);
        snapshot.set("health", health);

        // 6. 7-Day Trends
        ObjectNode trends = snapshot.putObject("trends");
        ArrayNode w7 = trends.putArray("workers7d");
        if (workers != null) {
            for (DailyRequestPoint p : workers.trend7d) {
                w7.addObject().put("date", p.date).put("requests", p.requests).put("errors", p.errors);
            }
        }
        ArrayNode d7 = trends.putArray("do7d");
        if (durableObjects != null) {
            for (DailyRequestPoint p : durableObjects.trend7d) {
                d7.addObject().put("date", p.date).put("requests", p.requests).put("errors", p.errors);
            }
        }
        ArrayNode g7 = trends.putArray("governor7d");
        if (driveStats != null) {
            for (GovernorDayPoint p : driveStats.trend7d) {
                g7.addObject()
                        .put("date", p.date)
                        .put("driveUnits", p.driveUnits)
                        .put("egressBytes", p.egressBytes)
                        .put("peakUnitsPerMin", p.peakUnitsPerMin)
                        .put("deferMinutes", p.deferMinutes)
                        .put("essentialMinutes", p.essentialMinutes);
            }
        }

        snapshot.put("dayOfMonth", dayOfMonth).put("daysInMonth", daysInMonth);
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

    private DriveStats fetchDriveStats() {
        try {
            var rows = db.query("""
                    SELECT day::text,
                           COALESCE(SUM(drive_units), 0),
                           COALESCE(SUM(egress_bytes), 0),
                           COALESCE(MAX(peak_units_per_min), 0),
                           COALESCE(SUM(defer_minutes), 0),
                           COALESCE(SUM(essential_minutes), 0)
                    FROM iqra.governor_daily
                    WHERE day >= CURRENT_DATE - INTERVAL '6 days'
                    GROUP BY day
                    ORDER BY day ASC
                    """, (rs, i) -> new GovernorDayPoint(
                rs.getString(1), rs.getLong(2), rs.getLong(3), rs.getLong(4), rs.getLong(5), rs.getLong(6)
            ));
            String today = LocalDate.now(ZoneOffset.UTC).toString();
            long unitsToday = 0, egressBytes = 0, peakPerMin = 0, deferMinutes = 0, essentialMinutes = 0;
            for (GovernorDayPoint p : rows) {
                if (today.equals(p.date)) {
                    unitsToday = p.driveUnits;
                    egressBytes = p.egressBytes;
                    peakPerMin = p.peakUnitsPerMin;
                    deferMinutes = p.deferMinutes;
                    essentialMinutes = p.essentialMinutes;
                }
            }
            return new DriveStats(unitsToday, egressBytes, peakPerMin, deferMinutes, essentialMinutes, rows);
        } catch (Exception e) {
            log.warn("capacity.drive.db_error type={} msg={}", e.getClass().getSimpleName(), snippet(e.getMessage()));
            return null;
        }
    }

    private PipelineHealth fetchPipelineHealth() {
        try {
            var counts = db.query("""
                    SELECT COALESCE(SUM(CASE WHEN received_at >= CURRENT_TIMESTAMP - INTERVAL '24 hours' THEN 1 ELSE 0 END), 0),
                           COUNT(*),
                           MAX(received_at)::text
                    FROM iqra.ingest_dead_letters
                    WHERE received_at >= CURRENT_TIMESTAMP - INTERVAL '7 days'
                    """, (rs, i) -> new Object[] { rs.getLong(1), rs.getLong(2), rs.getString(3) });
            long d24 = counts.isEmpty() ? 0 : (long) counts.getFirst()[0];
            long d7 = counts.isEmpty() ? 0 : (long) counts.getFirst()[1];
            String latestAt = counts.isEmpty() ? null : (String) counts.getFirst()[2];
            String topReason = null;
            if (d7 > 0) {
                var reasons = db.query("""
                        SELECT reason_code FROM iqra.ingest_dead_letters
                        WHERE received_at >= CURRENT_TIMESTAMP - INTERVAL '7 days'
                        GROUP BY reason_code ORDER BY COUNT(*) DESC LIMIT 1
                        """, (rs, i) -> rs.getString(1));
                if (!reasons.isEmpty()) topReason = reasons.getFirst();
            }
            return new PipelineHealth(d24, d7, topReason, latestAt);
        } catch (Exception e) {
            log.warn("capacity.pipeline.error type={} msg={}", e.getClass().getSimpleName(), snippet(e.getMessage()));
            return new PipelineHealth(0, 0, null, null);
        }
    }

    private ObjectNode buildDriveCard(DriveStats stats, DriveMonitoringHealth mon, String driveProjectId) {
        if (stats == null) return null;
        ObjectNode node = json.createObjectNode();
        node.put("id", "drive").put("vendor", "google").put("name", "Google Drive API")
                .put("planEn", "Standard Tier · Free").put("planAr", "الفئة القياسية · مجانية")
                .put("consoleUrl", driveProjectId.isBlank()
                        ? "https://console.cloud.google.com/apis/api/drive.googleapis.com/quotas"
                        : "https://console.cloud.google.com/apis/api/drive.googleapis.com/quotas?project=" + driveProjectId);

        ArrayNode meters = node.putArray("meters");
        meters.add(meter("Peak units / min", "ذروة الوحدات / دقيقة", "rate", pct(stats.peakPerMin, 1_000_000.0),
                formatCount(stats.peakPerMin), "1,000,000/min", null, "measured", "Gateway governor", "منظّم البوابة"));
        meters.add(meter("Daily egress (downloads)", "نقل البيانات اليومي (التنزيلات)", "hard", pct(stats.egressBytes, ONE_TIB_BYTES),
                formatBytes(stats.egressBytes), "1 TiB/day", null, "measured", "Gateway governor", "منظّم البوابة"));

        StringBuilder noteEn = new StringBuilder();
        StringBuilder noteAr = new StringBuilder();
        noteEn.append("Today: ").append(formatCount(stats.unitsToday)).append(" units · Per-user cap: 10,000/min");
        noteAr.append("اليوم: ").append(formatCount(stats.unitsToday)).append(" وحدة · حد المستخدم: 10,000/دقيقة");
        if (stats.deferMinutes > 0 || stats.essentialMinutes > 0) {
            noteEn.append(" · Defer ").append(stats.deferMinutes).append("m / Essential ").append(stats.essentialMinutes).append("m");
            noteAr.append(" · تأجيل ").append(stats.deferMinutes).append(" د / أساسي فقط ").append(stats.essentialMinutes).append(" د");
        }
        if (mon != null && mon.calls24h != null) {
            noteEn.append(" · 24h calls: ").append(formatCount(mon.calls24h));
            noteAr.append(" · طلبات (24 ساعة): ").append(formatCount(mon.calls24h));
        }
        node.put("noteEn", noteEn.toString()).put("noteAr", noteAr.toString());
        return node;
    }

    private DriveMonitoringHealth fetchDriveMonitoringHealth(String accessToken, String projectId, Instant now) {
        Instant start = now.minus(Duration.ofHours(24));
        String base = "metric.type=\"serviceruntime.googleapis.com/api/request_count\" AND resource.labels.service=\"drive.googleapis.com\"";
        var totalF = CompletableFuture.supplyAsync(() -> queryMonitoringValue(accessToken, projectId, base, start, now, "86400s", "ALIGN_SUM", "REDUCE_SUM"), IO_POOL);
        var e4F = CompletableFuture.supplyAsync(() -> queryMonitoringValue(accessToken, projectId, base + " AND metric.labels.response_code_class=\"4xx\"", start, now, "86400s", "ALIGN_SUM", "REDUCE_SUM"), IO_POOL);
        var e5F = CompletableFuture.supplyAsync(() -> queryMonitoringValue(accessToken, projectId, base + " AND metric.labels.response_code_class=\"5xx\"", start, now, "86400s", "ALIGN_SUM", "REDUCE_SUM"), IO_POOL);
        // NOTE: serviceruntime.googleapis.com/api/request_latencies is reported in SECONDS, not milliseconds.
        var latF = CompletableFuture.supplyAsync(() -> queryMonitoringValue(accessToken, projectId,
                "metric.type=\"serviceruntime.googleapis.com/api/request_latencies\" AND resource.labels.service=\"drive.googleapis.com\"",
                start, now, "86400s", "ALIGN_PERCENTILE_95", "REDUCE_PERCENTILE_95"), IO_POOL);
        CompletableFuture.allOf(totalF, e4F, e5F, latF).join();
        Double total = totalF.join();
        Double e4 = e4F.join();
        Double e5 = e5F.join();
        Double latSec = latF.join();
        return new DriveMonitoringHealth(
                total == null ? null : Math.round(total),
                e4 == null ? null : Math.round(e4),
                e5 == null ? null : Math.round(e5),
                latSec == null ? null : round1(latSec * 1000.0));
    }

    private NeonResult fetchNeon(String apiKey, String projectId, int dayOfMonth) {
        var projectFut = CompletableFuture.supplyAsync(() -> {
            try {
                var req = HttpRequest.newBuilder(URI.create("https://console.neon.tech/api/v2/projects/" + projectId))
                        .timeout(Duration.ofSeconds(5))
                        .header("Authorization", "Bearer " + apiKey)
                        .header("Accept", "application/json")
                        .GET().build();
                var res = http.send(req, HttpResponse.BodyHandlers.ofString());
                if (res.statusCode() != 200) {
                    log.warn("capacity.neon.http status={} body={}", res.statusCode(), snippet(res.body()));
                    return null;
                }
                return json.readTree(res.body()).path("project");
            } catch (Exception e) {
                log.warn("capacity.neon.error type={} msg={}", e.getClass().getSimpleName(), snippet(e.getMessage()));
                return null;
            }
        }, IO_POOL);

        var endpointsFut = CompletableFuture.supplyAsync(() -> {
            try {
                var req = HttpRequest.newBuilder(URI.create("https://console.neon.tech/api/v2/projects/" + projectId + "/endpoints"))
                        .timeout(Duration.ofSeconds(4))
                        .header("Authorization", "Bearer " + apiKey)
                        .header("Accept", "application/json")
                        .GET().build();
                var res = http.send(req, HttpResponse.BodyHandlers.ofString());
                if (res.statusCode() != 200) return null;
                JsonNode eps = json.readTree(res.body()).path("endpoints");
                if (!eps.isArray()) return null;
                int total = eps.size();
                int active = 0;
                for (JsonNode ep : eps) {
                    String st = ep.path("current_state").asText("");
                    if ("active".equalsIgnoreCase(st)) active++;
                }
                return new int[] { active, total };
            } catch (Exception e) {
                return null;
            }
        }, IO_POOL);

        CompletableFuture.allOf(projectFut, endpointsFut).join();
        JsonNode proj = projectFut.join();
        if (proj == null) return null;
        int[] epCounts = endpointsFut.join();

        long computeSec = proj.path("compute_time_seconds").asLong(0);
        double cuHours = computeSec / 3600.0;
        long storageBytes = proj.path("synthetic_storage_size").asLong(0);
        double storageMb = storageBytes / (1024.0 * 1024.0);
        long egressBytes = proj.path("data_transfer_bytes").asLong(0);
        long writtenBytes = proj.path("written_data_bytes").asLong(0);
        long activeSec = proj.path("active_time_seconds").asLong(0);

        ObjectNode node = json.createObjectNode();
        node.put("id", "neon").put("vendor", "neon").put("name", "Neon PostgreSQL")
                .put("planEn", "Free plan (scale-to-zero)").put("planAr", "الخطة المجانية (إيقاف تلقائي)")
                .put("consoleUrl", "https://console.neon.tech/");
        ArrayNode meters = node.putArray("meters");
        meters.add(meter("Compute hours", "ساعات الحوسبة", "hard", pct(cuHours, 100.0),
                String.format(Locale.ROOT, "%.1f CU-h", cuHours), "100 CU-h/mo",
                estimateDaysToLimit(cuHours, 100.0, dayOfMonth), "actual", "Neon API", "Neon API"));
        meters.add(meter("Storage", "التخزين", "hard", pct(storageMb, 1024.0),
                String.format(Locale.ROOT, "%.0f MB", storageMb), "1 GB", null, "actual", "Neon API", "Neon API"));
        if (egressBytes > 0) {
            double egressLimit = 5.0 * 1024 * 1024 * 1024;
            meters.add(meter("Egress transfer", "نقل البيانات الصادر", "hard", pct(egressBytes, egressLimit),
                    formatBytes(egressBytes), "5 GB/mo",
                    estimateDaysToLimit(egressBytes, egressLimit, dayOfMonth), "actual", "Neon API", "Neon API"));
        }
        StringBuilder noteEn = new StringBuilder();
        StringBuilder noteAr = new StringBuilder();
        if (activeSec > 0) {
            double activeHours = activeSec / 3600.0;
            noteEn.append(String.format(Locale.ROOT, "Active compute: %.1f h", activeHours));
            noteAr.append(String.format(Locale.ROOT, "التشغيل النشط: %.1f ساعة", activeHours));
        }
        if (writtenBytes > 0) {
            if (!noteEn.isEmpty()) { noteEn.append(" · "); noteAr.append(" · "); }
            noteEn.append("Written: ").append(formatBytes(writtenBytes));
            noteAr.append("البيانات المكتوبة: ").append(formatBytes(writtenBytes));
        }
        if (epCounts != null) {
            if (!noteEn.isEmpty()) { noteEn.append(" · "); noteAr.append(" · "); }
            noteEn.append("Endpoints active: ").append(epCounts[0]).append("/").append(epCounts[1]);
            noteAr.append("نقاط الاتصال النشطة: ").append(epCounts[0]).append("/").append(epCounts[1]);
        }
        if (!noteEn.isEmpty()) {
            node.put("noteEn", noteEn.toString()).put("noteAr", noteAr.toString());
        }
        return new NeonResult(node, writtenBytes, epCounts == null ? null : epCounts[0], epCounts == null ? null : epCounts[1]);
    }

    private WorkersResult fetchCloudflareWorkers(String token, String accountId, Instant now, boolean paid, int dayOfMonth) {
        Instant windowStart = paid
                ? clamp30d(now.atZone(ZoneOffset.UTC).toLocalDate().withDayOfMonth(1).atStartOfDay(ZoneOffset.UTC).toInstant(), now)
                : now.atZone(ZoneOffset.UTC).toLocalDate().atStartOfDay(ZoneOffset.UTC).toInstant();
        Instant trendStart = now.atZone(ZoneOffset.UTC).toLocalDate().minusDays(6).atStartOfDay(ZoneOffset.UTC).toInstant();

        String byScriptQuery = """
                query($account: String!, $dtSince: Time!, $dtUntil: Time!) {
                  viewer { accounts(filter: { accountTag: $account }) {
                    workersInvocationsAdaptive(limit: 200, filter: { datetime_geq: $dtSince, datetime_leq: $dtUntil }) {
                      dimensions { scriptName }
                      sum { requests errors }
                      quantiles { cpuTimeP50 cpuTimeP99 }
                    }
                  }}
                }
                """;
        String trendQuery = """
                query($account: String!, $dtSince: Time!, $dtUntil: Time!) {
                  viewer { accounts(filter: { accountTag: $account }) {
                    workersInvocationsAdaptive(limit: 200, filter: { datetime_geq: $dtSince, datetime_leq: $dtUntil }, orderBy: [date_ASC]) {
                      dimensions { date }
                      sum { requests errors }
                    }
                  }}
                }
                """;

        var scriptFut = CompletableFuture.supplyAsync(() -> queryCloudflare(token, byScriptQuery,
                json.createObjectNode().put("account", accountId).put("dtSince", windowStart.toString()).put("dtUntil", now.toString()),
                "workersInvocationsAdaptive"), IO_POOL);
        var trendFut = CompletableFuture.supplyAsync(() -> queryCloudflare(token, trendQuery,
                json.createObjectNode().put("account", accountId).put("dtSince", trendStart.toString()).put("dtUntil", now.toString()),
                "workersInvocationsAdaptive"), IO_POOL);

        CompletableFuture.allOf(scriptFut, trendFut).join();
        JsonNode groups = scriptFut.join();
        if (groups == null) return null;

        long totalReq = 0, totalErr = 0;
        long maxCpuP99Us = 0;
        Map<String, long[]> scriptAgg = new LinkedHashMap<>();
        for (JsonNode g : groups) {
            String script = g.path("dimensions").path("scriptName").asText("unknown");
            long req = g.path("sum").path("requests").asLong(0);
            long err = g.path("sum").path("errors").asLong(0);
            long p50 = g.path("quantiles").path("cpuTimeP50").asLong(0);
            long p99 = g.path("quantiles").path("cpuTimeP99").asLong(0);
            totalReq += req;
            totalErr += err;
            if (p99 > maxCpuP99Us) maxCpuP99Us = p99;
            long[] cur = scriptAgg.computeIfAbsent(script, k -> new long[4]);
            cur[0] += req;
            cur[1] += err;
            if (p50 > cur[2]) cur[2] = p50;
            if (p99 > cur[3]) cur[3] = p99;
        }
        List<WorkerScriptStat> byScript = new ArrayList<>();
        for (var e : scriptAgg.entrySet()) {
            long r = e.getValue()[0];
            long er = e.getValue()[1];
            byScript.add(new WorkerScriptStat(e.getKey(), r, er, r > 0 ? round2(er * 100.0 / r) : 0.0,
                    round1(e.getValue()[2] / 1000.0), round1(e.getValue()[3] / 1000.0)));
        }
        byScript.sort(Comparator.comparingLong(WorkerScriptStat::requests).reversed());

        List<DailyRequestPoint> trend7d = new ArrayList<>();
        JsonNode tGroups = trendFut.join();
        if (tGroups != null) {
            Map<String, long[]> dayAgg = new LinkedHashMap<>();
            for (JsonNode g : tGroups) {
                String d = g.path("dimensions").path("date").asText("");
                if (d.isBlank()) continue;
                long[] cur = dayAgg.computeIfAbsent(d, k -> new long[2]);
                cur[0] += g.path("sum").path("requests").asLong(0);
                cur[1] += g.path("sum").path("errors").asLong(0);
            }
            for (var e : dayAgg.entrySet()) {
                trend7d.add(new DailyRequestPoint(e.getKey(), e.getValue()[0], e.getValue()[1]));
            }
            trend7d.sort(Comparator.comparing(DailyRequestPoint::date));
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
                paid ? estimateDaysToLimit(totalReq, limit, dayOfMonth) : null,
                "actual", "Cloudflare", "Cloudflare"));
        double errPct = totalReq > 0 ? (totalErr * 100.0 / totalReq) : 0.0;
        double cpuMs = maxCpuP99Us / 1000.0;
        node.put("noteEn", String.format(Locale.ROOT, "Errors: %d (%.2f%%) · CPU p99: %.1f ms", totalErr, errPct, cpuMs))
                .put("noteAr", String.format(Locale.ROOT, "الأخطاء: %d (%.2f%%) · زمن CPU p99: %.1f مللي ثانية", totalErr, errPct, cpuMs));
        return new WorkersResult(node, totalReq, totalErr, round1(cpuMs), byScript, trend7d);
    }

    private DurableObjectsResult fetchCloudflareDurableObjects(String token, String accountId, Instant now, boolean paid, int dayOfMonth) {
        LocalDate todayUtc = now.atZone(ZoneOffset.UTC).toLocalDate();
        LocalDate startWindow = paid ? todayUtc.withDayOfMonth(1) : todayUtc;
        LocalDate trendStart = paid && todayUtc.withDayOfMonth(1).isBefore(todayUtc.minusDays(6))
                ? todayUtc.withDayOfMonth(1)
                : todayUtc.minusDays(6);

        // Primary query: daily requests (+ errors fallback)
        var coreFut = CompletableFuture.supplyAsync(() -> {
            String qWithErr = """
                    query($account: String!, $since: Date!) {
                      viewer { accounts(filter: { accountTag: $account }) {
                        durableObjectsInvocationsAdaptiveGroups(limit: 200, filter: { date_geq: $since }, orderBy: [date_ASC]) {
                          dimensions { date }
                          sum { requests errors }
                        }
                      }}
                    }
                    """;
            JsonNode res = queryCloudflare(token, qWithErr,
                    json.createObjectNode().put("account", accountId).put("since", trendStart.toString()),
                    "durableObjectsInvocationsAdaptiveGroups");
            if (res != null) return res;
            String qReqOnly = """
                    query($account: String!, $since: Date!) {
                      viewer { accounts(filter: { accountTag: $account }) {
                        durableObjectsInvocationsAdaptiveGroups(limit: 200, filter: { date_geq: $since }, orderBy: [date_ASC]) {
                          dimensions { date }
                          sum { requests }
                        }
                      }}
                    }
                    """;
            return queryCloudflare(token, qReqOnly,
                    json.createObjectNode().put("account", accountId).put("since", trendStart.toString()),
                    "durableObjectsInvocationsAdaptiveGroups");
        }, IO_POOL);

        // Isolated optional sub-query A: SQLite rows read/written
        var rowsFut = CompletableFuture.supplyAsync(() -> queryCloudflare(token, """
                query($account: String!, $since: Date!) {
                  viewer { accounts(filter: { accountTag: $account }) {
                    durableObjectsPeriodicGroups(limit: 200, filter: { date_geq: $since }) {
                      sum { rowsRead rowsWritten }
                    }
                  }}
                }
                """, json.createObjectNode().put("account", accountId).put("since", startWindow.toString()),
                "durableObjectsPeriodicGroups"), IO_POOL);

        // Isolated optional sub-query B: activeTime -> GB-s duration
        var durFut = CompletableFuture.supplyAsync(() -> queryCloudflare(token, """
                query($account: String!, $since: Date!) {
                  viewer { accounts(filter: { accountTag: $account }) {
                    durableObjectsPeriodicGroups(limit: 200, filter: { date_geq: $since }) {
                      sum { activeTime }
                    }
                  }}
                }
                """, json.createObjectNode().put("account", accountId).put("since", startWindow.toString()),
                "durableObjectsPeriodicGroups"), IO_POOL);

        // Isolated optional sub-query C: SQLite / DO storedBytes
        var storageFut = CompletableFuture.supplyAsync(() -> queryCloudflare(token, """
                query($account: String!, $since: Date!) {
                  viewer { accounts(filter: { accountTag: $account }) {
                    durableObjectsStorageGroups(limit: 100, filter: { date_geq: $since }) {
                      max { storedBytes }
                    }
                  }}
                }
                """, json.createObjectNode().put("account", accountId).put("since", todayUtc.minusDays(6).toString()),
                "durableObjectsStorageGroups"), IO_POOL);

        CompletableFuture.allOf(coreFut, rowsFut, durFut, storageFut).join();
        JsonNode core = coreFut.join();
        if (core == null) return null;

        Map<String, long[]> dayAgg = new LinkedHashMap<>();
        long windowReq = 0, windowErr = 0;
        for (JsonNode g : core) {
            String d = g.path("dimensions").path("date").asText("");
            long r = g.path("sum").path("requests").asLong(0);
            long er = g.path("sum").path("errors").asLong(0);
            if (!d.isBlank()) {
                long[] cur = dayAgg.computeIfAbsent(d, k -> new long[2]);
                cur[0] += r;
                cur[1] += er;
                if (!LocalDate.parse(d).isBefore(startWindow)) {
                    windowReq += r;
                    windowErr += er;
                }
            }
        }
        List<DailyRequestPoint> trend7d = new ArrayList<>();
        LocalDate sevenDaysAgo = todayUtc.minusDays(6);
        for (var e : dayAgg.entrySet()) {
            if (!LocalDate.parse(e.getKey()).isBefore(sevenDaysAgo)) {
                trend7d.add(new DailyRequestPoint(e.getKey(), e.getValue()[0], e.getValue()[1]));
            }
        }
        trend7d.sort(Comparator.comparing(DailyRequestPoint::date));

        Long rowsWritten = null, rowsRead = null;
        JsonNode rNode = rowsFut.join();
        if (rNode != null) {
            long rw = 0, rr = 0;
            for (JsonNode g : rNode) {
                rw += g.path("sum").path("rowsWritten").asLong(0);
                rr += g.path("sum").path("rowsRead").asLong(0);
            }
            rowsWritten = rw;
            rowsRead = rr;
        }

        Double durationGbSec = null;
        JsonNode dNode = durFut.join();
        if (dNode != null) {
            long activeUs = 0;
            for (JsonNode g : dNode) activeUs += g.path("sum").path("activeTime").asLong(0);
            durationGbSec = activeTimeUsToGbSec(activeUs);
        }

        Long storedBytes = null;
        JsonNode sNode = storageFut.join();
        if (sNode != null) {
            long maxStored = 0;
            for (JsonNode g : sNode) maxStored = Math.max(maxStored, g.path("max").path("storedBytes").asLong(0));
            if (maxStored > 0) storedBytes = maxStored;
        }

        double reqLimit = paid ? 1_000_000.0 : 100_000.0;
        String reqLimitText = paid ? "1M/mo" : "100,000/day";
        ObjectNode node = json.createObjectNode();
        node.put("id", "durable-objects").put("vendor", "cloudflare").put("name", "Cloudflare Durable Objects")
                .put("planEn", paid ? "Workers Paid" : "Workers Free · 100k/day (~3M/mo)")
                .put("planAr", paid ? "Workers المدفوعة" : "Workers المجانية · 100 ألف/يوم (~3 مليون/شهر)")
                .put("consoleUrl", "https://dash.cloudflare.com/");
        ArrayNode meters = node.putArray("meters");
        meters.add(meter(
                paid ? "Monthly requests" : "Today's requests (UTC)",
                paid ? "الطلبات الشهرية" : "طلبات اليوم (UTC)",
                paid ? "free" : "hard",
                pct(windowReq, reqLimit),
                formatCount(windowReq),
                reqLimitText,
                paid ? estimateDaysToLimit(windowReq, reqLimit, dayOfMonth) : null,
                "actual", "Cloudflare", "Cloudflare"));

        if (rowsWritten != null) {
            double rowLimit = paid ? 50_000_000.0 : 100_000.0;
            meters.add(meter("SQLite rows written", "صفوف SQLite المكتوبة", paid ? "free" : "hard",
                    pct(rowsWritten, rowLimit), formatCount(rowsWritten), paid ? "50M/mo" : "100,000/day",
                    paid ? estimateDaysToLimit(rowsWritten, rowLimit, dayOfMonth) : null,
                    "actual", "Cloudflare", "Cloudflare"));
        }
        if (durationGbSec != null) {
            double durLimit = paid ? 400_000.0 : 13_000.0;
            meters.add(meter("Duration (GB-s)", "مدة التشغيل (GB-s)", paid ? "free" : "hard",
                    pct(durationGbSec, durLimit), String.format(Locale.ROOT, "%.1f GB-s", durationGbSec),
                    paid ? "400,000 GB-s/mo" : "13,000 GB-s/day",
                    paid ? estimateDaysToLimit(durationGbSec, durLimit, dayOfMonth) : null,
                    "actual", "Cloudflare", "Cloudflare"));
        }

        StringBuilder noteEn = new StringBuilder();
        StringBuilder noteAr = new StringBuilder();
        noteEn.append(paid ? "Paid: 1M req/mo · 400k GB-s" : "Free hard cap: 100k req/day · 13k GB-s/day");
        noteAr.append(paid ? "المدفوعة: 1M طلب/شهر · 400k GB-s" : "الحد الصارم للمجانية: 100 ألف طلب/يوم · 13 ألف GB-s/يوم");
        if (rowsRead != null) {
            noteEn.append(" · Rows read: ").append(formatCount(rowsRead));
            noteAr.append(" · صفوف مقروءة: ").append(formatCount(rowsRead));
        }
        if (storedBytes != null) {
            noteEn.append(" · Stored: ").append(formatBytes(storedBytes));
            noteAr.append(" · التخزين: ").append(formatBytes(storedBytes));
        }
        if (windowErr > 0) {
            noteEn.append(" · Errors: ").append(windowErr);
            noteAr.append(" · الأخطاء: ").append(windowErr);
        }
        node.put("noteEn", noteEn.toString()).put("noteAr", noteAr.toString());
        return new DurableObjectsResult(node, windowReq, windowErr, rowsWritten, rowsRead, durationGbSec, storedBytes, trend7d);
    }

    private ObjectNode fetchCloudflareQueues(String token, String accountId, Instant now, int dayOfMonth) {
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
                formatCount(totalOps), "1M/mo", estimateDaysToLimit(totalOps, 1_000_000.0, dayOfMonth),
                "actual", "Cloudflare", "Cloudflare"));
        if (avgBacklog > 0) {
            node.put("noteEn", String.format(Locale.ROOT, "Peak avg backlog: %.0f messages", avgBacklog))
                    .put("noteAr", String.format(Locale.ROOT, "أعلى متوسط تراكم: %.0f رسالة", avgBacklog));
        }
        return node;
    }

    private CloudRunResult fetchCloudRunMonitoring(String accessToken, String projectId, Instant now, int dayOfMonth) {
        Instant mtdStart = now.atZone(ZoneOffset.UTC).toLocalDate().withDayOfMonth(1).atStartOfDay(ZoneOffset.UTC).toInstant();
        Instant dayStart = now.minus(Duration.ofHours(24));

        var mtdReqF = CompletableFuture.supplyAsync(() -> queryMonitoringValue(accessToken, projectId,
                "metric.type=\"run.googleapis.com/request_count\"", mtdStart, now, "2592000s", "ALIGN_SUM", "REDUCE_SUM"), IO_POOL);
        var mtdVcpuF = CompletableFuture.supplyAsync(() -> queryMonitoringValue(accessToken, projectId,
                "metric.type=\"run.googleapis.com/container/billable_instance_time\"", mtdStart, now, "2592000s", "ALIGN_SUM", "REDUCE_SUM"), IO_POOL);
        var req24F = CompletableFuture.supplyAsync(() -> queryMonitoringValue(accessToken, projectId,
                "metric.type=\"run.googleapis.com/request_count\"", dayStart, now, "86400s", "ALIGN_SUM", "REDUCE_SUM"), IO_POOL);
        var err4F = CompletableFuture.supplyAsync(() -> queryMonitoringValue(accessToken, projectId,
                "metric.type=\"run.googleapis.com/request_count\" AND metric.labels.response_code_class=\"4xx\"", dayStart, now, "86400s", "ALIGN_SUM", "REDUCE_SUM"), IO_POOL);
        var err5F = CompletableFuture.supplyAsync(() -> queryMonitoringValue(accessToken, projectId,
                "metric.type=\"run.googleapis.com/request_count\" AND metric.labels.response_code_class=\"5xx\"", dayStart, now, "86400s", "ALIGN_SUM", "REDUCE_SUM"), IO_POOL);
        var lat50F = CompletableFuture.supplyAsync(() -> queryMonitoringValue(accessToken, projectId,
                "metric.type=\"run.googleapis.com/request_latencies\"", dayStart, now, "86400s", "ALIGN_PERCENTILE_50", "REDUCE_PERCENTILE_50"), IO_POOL);
        var lat95F = CompletableFuture.supplyAsync(() -> queryMonitoringValue(accessToken, projectId,
                "metric.type=\"run.googleapis.com/request_latencies\"", dayStart, now, "86400s", "ALIGN_PERCENTILE_95", "REDUCE_PERCENTILE_95"), IO_POOL);
        var coldF = CompletableFuture.supplyAsync(() -> queryMonitoringValue(accessToken, projectId,
                "metric.type=\"run.googleapis.com/container/startup_latencies\"", dayStart, now, "86400s", "ALIGN_PERCENTILE_95", "REDUCE_PERCENTILE_95"), IO_POOL);
        var memF = CompletableFuture.supplyAsync(() -> queryMonitoringValue(accessToken, projectId,
                "metric.type=\"run.googleapis.com/container/memory/utilizations\"", dayStart, now, "86400s", "ALIGN_PERCENTILE_95", "REDUCE_PERCENTILE_95"), IO_POOL);
        var cpuF = CompletableFuture.supplyAsync(() -> queryMonitoringValue(accessToken, projectId,
                "metric.type=\"run.googleapis.com/container/cpu/utilizations\"", dayStart, now, "86400s", "ALIGN_PERCENTILE_95", "REDUCE_PERCENTILE_95"), IO_POOL);
        var instF = CompletableFuture.supplyAsync(() -> queryMonitoringValue(accessToken, projectId,
                "metric.type=\"run.googleapis.com/container/instance_count\"", dayStart, now, "86400s", "ALIGN_MAX", "REDUCE_MAX"), IO_POOL);

        CompletableFuture.allOf(mtdReqF, mtdVcpuF, req24F, err4F, err5F, lat50F, lat95F, coldF, memF, cpuF, instF).join();
        Double mtdReq = mtdReqF.join();
        Double mtdVcpu = mtdVcpuF.join();
        if (mtdReq == null && mtdVcpu == null) return null;

        long reqVal = mtdReq == null ? 0 : Math.round(mtdReq);
        long vcpuVal = mtdVcpu == null ? 0 : Math.round(mtdVcpu);
        ObjectNode node = json.createObjectNode();
        node.put("id", "cloud-run").put("vendor", "google").put("name", "Google Cloud Run")
                .put("planEn", "Always Free allowance").put("planAr", "الحصة المجانية الدائمة")
                .put("consoleUrl", "https://console.cloud.google.com/run?project=" + projectId);
        ArrayNode meters = node.putArray("meters");
        meters.add(meter("Monthly requests", "الطلبات الشهرية", "free", pct(reqVal, 2_000_000.0),
                formatCount(reqVal), "2M/mo", estimateDaysToLimit(reqVal, 2_000_000.0, dayOfMonth),
                "actual", "Cloud Monitoring", "Cloud Monitoring"));
        if (mtdVcpu != null) {
            meters.add(meter("Billable instance time", "زمن التشغيل القابل للفوترة", "free", pct(vcpuVal, 180_000.0),
                    formatCount(vcpuVal) + " s", "180,000 vCPU-s/mo",
                    estimateDaysToLimit(vcpuVal, 180_000.0, dayOfMonth),
                    "actual", "Cloud Monitoring", "Cloud Monitoring"));
        }

        CloudRunHealth health = new CloudRunHealth(
                req24F.join() == null ? 0L : Math.round(req24F.join()),
                err4F.join() == null ? 0L : Math.round(err4F.join()),
                err5F.join() == null ? 0L : Math.round(err5F.join()),
                lat50F.join() == null ? null : round1(lat50F.join()),
                lat95F.join() == null ? null : round1(lat95F.join()),
                coldF.join() == null ? null : round1(coldF.join()),
                memF.join() == null ? null : round1(memF.join() * 100.0),
                cpuF.join() == null ? null : round1(cpuF.join() * 100.0),
                instF.join() == null ? null : Math.round(instF.join()));

        StringBuilder noteEn = new StringBuilder();
        StringBuilder noteAr = new StringBuilder();
        if (health.latencyP95Ms != null) {
            noteEn.append("p95: ").append(health.latencyP95Ms).append(" ms");
            noteAr.append("زمن p95: ").append(health.latencyP95Ms).append(" مللي ثانية");
        }
        if (health.memoryPeakPct != null) {
            if (!noteEn.isEmpty()) { noteEn.append(" · "); noteAr.append(" · "); }
            noteEn.append("Mem p95: ").append(health.memoryPeakPct).append("%");
            noteAr.append("الذاكرة p95: ").append(health.memoryPeakPct).append("%");
        }
        if (health.err5xx24h > 0) {
            if (!noteEn.isEmpty()) { noteEn.append(" · "); noteAr.append(" · "); }
            noteEn.append("5xx (24h): ").append(health.err5xx24h);
            noteAr.append("أخطاء 5xx (24س): ").append(health.err5xx24h);
        }
        if (!noteEn.isEmpty()) node.put("noteEn", noteEn.toString()).put("noteAr", noteAr.toString());

        boolean withinFree = reqVal < 2_000_000L && vcpuVal < 180_000L;
        return new CloudRunResult(node, withinFree, health);
    }

    private ObjectNode buildHealthNode(
            WorkersResult workers,
            DurableObjectsResult durableObjects,
            CloudRunResult cloudRun,
            DriveStats driveStats,
            DriveMonitoringHealth driveMon,
            NeonResult neon,
            PipelineHealth pipeline) {
        ObjectNode health = json.createObjectNode();
        ArrayNode alerts = health.putArray("alerts");
        ArrayNode services = health.putArray("services");

        // Evaluate actionable alerts
        if (cloudRun != null && cloudRun.health != null && cloudRun.health.err5xx24h > 0) {
            double rate = cloudRun.health.req24h > 0 ? (cloudRun.health.err5xx24h * 100.0 / cloudRun.health.req24h) : 0.0;
            String sev = (cloudRun.health.err5xx24h >= 5 || rate >= 2.0) ? "high" : "mid";
            alerts.addObject()
                    .put("id", "cloud-run-5xx")
                    .put("severity", sev)
                    .put("titleEn", String.format(Locale.ROOT, "Cloud Run returned %d 5xx error(s) in 24h", cloudRun.health.err5xx24h))
                    .put("titleAr", String.format(Locale.ROOT, "سجّل Cloud Run عدد %d خطأ 5xx خلال 24 ساعة", cloudRun.health.err5xx24h))
                    .put("detailEn", String.format(Locale.ROOT, "Error rate: %.2f%% of %d requests", rate, cloudRun.health.req24h))
                    .put("detailAr", String.format(Locale.ROOT, "نسبة الأخطاء: %.2f%% من أصل %d طلبًا", rate, cloudRun.health.req24h));
        }

        if (workers != null && workers.totalErr > 0 && workers.totalReq > 0) {
            double rate = workers.totalErr * 100.0 / workers.totalReq;
            if (rate >= 1.0) {
                alerts.addObject()
                        .put("id", "workers-errors")
                        .put("severity", rate >= 5.0 ? "high" : "mid")
                        .put("titleEn", String.format(Locale.ROOT, "Cloudflare Workers error rate is %.2f%%", rate))
                        .put("titleAr", String.format(Locale.ROOT, "نسبة أخطاء Cloudflare Workers بلغت %.2f%%", rate))
                        .put("detailEn", String.format(Locale.ROOT, "%d errors across %s requests", workers.totalErr, formatCount(workers.totalReq)))
                        .put("detailAr", String.format(Locale.ROOT, "%d خطأ من أصل %s طلب", workers.totalErr, formatCount(workers.totalReq)));
            }
        }

        if (pipeline != null && pipeline.deadLetters24h > 0) {
            alerts.addObject()
                    .put("id", "ingest-dead-letters")
                    .put("severity", pipeline.deadLetters24h >= 10 ? "high" : "mid")
                    .put("titleEn", String.format(Locale.ROOT, "%d failed ingest event(s) in dead-letter queue (24h)", pipeline.deadLetters24h))
                    .put("titleAr", String.format(Locale.ROOT, "%d حدث استيعاب فاشل في طابور المراجعة (24 ساعة)", pipeline.deadLetters24h))
                    .put("detailEn", pipeline.topReasonCode != null ? "Top reason: " + pipeline.topReasonCode : "Inspect ingest_dead_letters table.")
                    .put("detailAr", pipeline.topReasonCode != null ? "السبب الأبرز: " + pipeline.topReasonCode : "راجع جدول ingest_dead_letters.");
        }

        long drive5xx = driveMon != null && driveMon.err5xx24h != null ? driveMon.err5xx24h : 0;
        long deferToday = driveStats != null ? driveStats.deferMinutes : 0;
        if (drive5xx > 0 || deferToday > 15) {
            alerts.addObject()
                    .put("id", "drive-errors")
                    .put("severity", "mid")
                    .put("titleEn", drive5xx > 0
                            ? String.format(Locale.ROOT, "Google Drive API returned %d 5xx error(s) (24h)", drive5xx)
                            : String.format(Locale.ROOT, "Drive governor deferred traffic for %d min today", deferToday))
                    .put("titleAr", drive5xx > 0
                            ? String.format(Locale.ROOT, "أرجع Google Drive API عدد %d خطأ 5xx خلال 24 ساعة", drive5xx)
                            : String.format(Locale.ROOT, "قام منظّم Drive بتأجيل الطلبات لمدة %d دقيقة اليوم", deferToday))
                    .put("detailEn", String.format(Locale.ROOT, "Defer today: %dm · 5xx: %d", deferToday, drive5xx))
                    .put("detailAr", String.format(Locale.ROOT, "التأجيل اليوم: %d د · أخطاء 5xx: %d", deferToday, drive5xx));
        }

        boolean hasHigh = false, hasMid = false;
        for (JsonNode a : alerts) {
            if ("high".equals(a.path("severity").asText())) hasHigh = true;
            else hasMid = true;
        }
        health.put("status", hasHigh ? "bad" : hasMid ? "warn" : "ok");

        // Unified Service Health rows
        if (cloudRun != null && cloudRun.health != null) {
            CloudRunHealth h = cloudRun.health;
            double rate5 = h.req24h > 0 ? (h.err5xx24h * 100.0 / h.req24h) : 0.0;
            String st = h.err5xx24h >= 5 || rate5 >= 2.0 ? "bad" : h.err5xx24h > 0 ? "warn" : "ok";
            services.addObject()
                    .put("id", "cloud-run")
                    .put("name", "Google Cloud Run")
                    .put("status", st)
                    .put("errorRateText", String.format(Locale.ROOT, "5xx: %d (%.2f%%) · 4xx: %d", h.err5xx24h, rate5, h.err4xx24h))
                    .put("latencyText", h.latencyP95Ms != null ? String.format(Locale.ROOT, "p50 %s · p95 %s", formatDurationMs(h.latencyP50Ms != null ? h.latencyP50Ms : 0.0), formatDurationMs(h.latencyP95Ms)) : "—")
                    .put("detailEn", String.format(Locale.ROOT, "Cold start p95: %s · Mem p95: %s · CPU p95: %s · Peak inst: %s",
                            h.coldStartP95Ms != null ? formatDurationMs(h.coldStartP95Ms) : "—",
                            h.memoryPeakPct != null ? h.memoryPeakPct + "%" : "—",
                            h.cpuP95Pct != null ? h.cpuP95Pct + "%" : "—",
                            h.peakInstances != null ? h.peakInstances : "—"))
                    .put("detailAr", String.format(Locale.ROOT, "الإقلاع البارد p95: %s · الذاكرة p95: %s · المعالج p95: %s · ذروة النسخ: %s",
                            h.coldStartP95Ms != null ? formatDurationMs(h.coldStartP95Ms) : "—",
                            h.memoryPeakPct != null ? h.memoryPeakPct + "%" : "—",
                            h.cpuP95Pct != null ? h.cpuP95Pct + "%" : "—",
                            h.peakInstances != null ? h.peakInstances : "—"))
                    .put("consoleUrl", "https://console.cloud.google.com/run?project=" + gcpMonitoringProjectId);
        } else {
            services.addObject().put("id", "cloud-run").put("name", "Google Cloud Run").put("status", "unknown")
                    .put("errorRateText", "—").put("latencyText", "—")
                    .put("detailEn", "Monitoring data unavailable").put("detailAr", "بيانات المراقبة غير متاحة")
                    .put("consoleUrl", "https://console.cloud.google.com/run");
        }

        if (workers != null) {
            double errPct = workers.totalReq > 0 ? (workers.totalErr * 100.0 / workers.totalReq) : 0.0;
            String st = errPct >= 5.0 ? "bad" : errPct >= 1.0 ? "warn" : "ok";
            services.addObject()
                    .put("id", "workers")
                    .put("name", "Cloudflare Workers")
                    .put("status", st)
                    .put("errorRateText", String.format(Locale.ROOT, "%d (%.2f%%)", workers.totalErr, errPct))
                    .put("latencyText", String.format(Locale.ROOT, "CPU p99 %.1fms", workers.maxCpuP99Ms))
                    .put("detailEn", String.format(Locale.ROOT, "%d active script(s) · %s requests", workers.byScript.size(), formatCount(workers.totalReq)))
                    .put("detailAr", String.format(Locale.ROOT, "%d خدمة نشطة · %s طلب", workers.byScript.size(), formatCount(workers.totalReq)))
                    .put("consoleUrl", "https://dash.cloudflare.com/");
        }

        if (durableObjects != null) {
            double errPct = durableObjects.totalReq > 0 ? (durableObjects.totalErr * 100.0 / durableObjects.totalReq) : 0.0;
            String st = errPct >= 5.0 ? "bad" : errPct >= 1.0 ? "warn" : "ok";
            services.addObject()
                    .put("id", "durable-objects")
                    .put("name", "Durable Objects")
                    .put("status", st)
                    .put("errorRateText", String.format(Locale.ROOT, "%d (%.2f%%)", durableObjects.totalErr, errPct))
                    .put("latencyText", durableObjects.durationGbSec != null ? String.format(Locale.ROOT, "%.1f GB-s", durableObjects.durationGbSec) : "—")
                    .put("detailEn", String.format(Locale.ROOT, "Rows written: %s · Stored: %s",
                            durableObjects.rowsWritten != null ? formatCount(durableObjects.rowsWritten) : "—",
                            durableObjects.storedBytes != null ? formatBytes(durableObjects.storedBytes) : "—"))
                    .put("detailAr", String.format(Locale.ROOT, "صفوف مكتوبة: %s · التخزين: %s",
                            durableObjects.rowsWritten != null ? formatCount(durableObjects.rowsWritten) : "—",
                            durableObjects.storedBytes != null ? formatBytes(durableObjects.storedBytes) : "—"))
                    .put("consoleUrl", "https://dash.cloudflare.com/");
        }

        if (driveStats != null) {
            String st = drive5xx > 0 || deferToday > 15 ? "warn" : "ok";
            String errText = (driveMon != null && (driveMon.err4xx24h != null || driveMon.err5xx24h != null))
                    ? String.format(Locale.ROOT, "5xx: %d · 4xx: %d", drive5xx, driveMon.err4xx24h != null ? driveMon.err4xx24h : 0)
                    : "—";
            String latText = driveMon != null && driveMon.latencyP95Ms != null
                    ? String.format(Locale.ROOT, "p95 %.0fms", driveMon.latencyP95Ms)
                    : "—";
            services.addObject()
                    .put("id", "drive")
                    .put("name", "Google Drive API")
                    .put("status", st)
                    .put("errorRateText", errText)
                    .put("latencyText", latText)
                    .put("detailEn", String.format(Locale.ROOT, "Defer today: %dm · Essential: %dm", driveStats.deferMinutes, driveStats.essentialMinutes))
                    .put("detailAr", String.format(Locale.ROOT, "تأجيل اليوم: %d د · أساسي فقط: %d د", driveStats.deferMinutes, driveStats.essentialMinutes))
                    .put("consoleUrl", gcpDriveProjectId.isBlank()
                            ? "https://console.cloud.google.com/apis/api/drive.googleapis.com/quotas"
                            : "https://console.cloud.google.com/apis/api/drive.googleapis.com/quotas?project=" + gcpDriveProjectId);
        }

        if (neon != null) {
            services.addObject()
                    .put("id", "neon")
                    .put("name", "Neon PostgreSQL")
                    .put("status", "ok")
                    .put("errorRateText", "—")
                    .put("latencyText", "—")
                    .put("detailEn", neon.endpointsTotal != null
                            ? String.format(Locale.ROOT, "Endpoints active: %d/%d · Written: %s", neon.endpointsActive, neon.endpointsTotal, formatBytes(neon.writtenBytes))
                            : String.format(Locale.ROOT, "Written: %s", formatBytes(neon.writtenBytes)))
                    .put("detailAr", neon.endpointsTotal != null
                            ? String.format(Locale.ROOT, "نقاط الاتصال النشطة: %d/%d · البيانات المكتوبة: %s", neon.endpointsActive, neon.endpointsTotal, formatBytes(neon.writtenBytes))
                            : String.format(Locale.ROOT, "البيانات المكتوبة: %s", formatBytes(neon.writtenBytes)))
                    .put("consoleUrl", "https://console.neon.tech/");
        }

        if (pipeline != null) {
            String st = pipeline.deadLetters24h >= 10 ? "bad" : pipeline.deadLetters24h > 0 ? "warn" : "ok";
            services.addObject()
                    .put("id", "pipeline")
                    .put("name", "Ingest Pipeline")
                    .put("status", st)
                    .put("errorRateText", String.format(Locale.ROOT, "24h: %d · 7d: %d", pipeline.deadLetters24h, pipeline.deadLetters7d))
                    .put("latencyText", "—")
                    .put("detailEn", pipeline.topReasonCode != null ? "Top reason: " + pipeline.topReasonCode : "No dead letters in the last 7 days")
                    .put("detailAr", pipeline.topReasonCode != null ? "السبب الأبرز: " + pipeline.topReasonCode : "لا توجد أحداث فاشلة خلال آخر 7 أيام")
                    .put("consoleUrl", "");
        }

        // Workers breakdown by script
        ArrayNode scriptsArr = health.putArray("workersByScript");
        if (workers != null) {
            for (WorkerScriptStat s : workers.byScript) {
                scriptsArr.addObject()
                        .put("scriptName", s.scriptName)
                        .put("requests", s.requests)
                        .put("errors", s.errors)
                        .put("errorRatePct", s.errorRatePct)
                        .put("cpuP50Ms", s.cpuP50Ms)
                        .put("cpuP99Ms", s.cpuP99Ms);
            }
        }

        // Structured sub-objects for consumers
        if (cloudRun != null && cloudRun.health != null) {
            CloudRunHealth h = cloudRun.health;
            ObjectNode cr = health.putObject("cloudRun")
                    .put("requests24h", h.req24h)
                    .put("errors4xx24h", h.err4xx24h)
                    .put("errors5xx24h", h.err5xx24h);
            if (h.latencyP50Ms != null) cr.put("latencyP50Ms", h.latencyP50Ms);
            if (h.latencyP95Ms != null) cr.put("latencyP95Ms", h.latencyP95Ms);
            if (h.coldStartP95Ms != null) cr.put("coldStartP95Ms", h.coldStartP95Ms);
            if (h.memoryPeakPct != null) cr.put("memoryPeakPct", h.memoryPeakPct);
            if (h.cpuP95Pct != null) cr.put("cpuP95Pct", h.cpuP95Pct);
            if (h.peakInstances != null) cr.put("peakInstances", h.peakInstances);
        }
        if (pipeline != null) {
            ObjectNode p = health.putObject("pipeline")
                    .put("deadLetters24h", pipeline.deadLetters24h)
                    .put("deadLetters7d", pipeline.deadLetters7d);
            if (pipeline.topReasonCode != null) p.put("topReasonCode", pipeline.topReasonCode);
            if (pipeline.latestAt != null) p.put("latestAt", pipeline.latestAt);
        }
        return health;
    }

    private JsonNode queryCloudflare(String token, String query, ObjectNode variables, String dataset) {
        try {
            ObjectNode payload = json.createObjectNode().put("query", query);
            payload.set("variables", variables);
            var req = HttpRequest.newBuilder(URI.create("https://api.cloudflare.com/client/v4/graphql"))
                    .timeout(Duration.ofSeconds(5))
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

    private Double queryMonitoringValue(String accessToken, String projectId, String filter,
                                        Instant start, Instant end, String alignmentPeriod,
                                        String aligner, String reducer) {
        try {
            String url = "https://monitoring.googleapis.com/v3/projects/" + encode(projectId) + "/timeSeries"
                    + "?filter=" + encode(filter)
                    + "&interval.startTime=" + encode(start.toString())
                    + "&interval.endTime=" + encode(end.toString())
                    + "&aggregation.alignmentPeriod=" + encode(alignmentPeriod)
                    + "&aggregation.perSeriesAligner=" + encode(aligner)
                    + "&aggregation.crossSeriesReducer=" + encode(reducer);
            var req = HttpRequest.newBuilder(URI.create(url))
                    .timeout(Duration.ofSeconds(5))
                    .header("Authorization", "Bearer " + accessToken)
                    .header("Accept", "application/json")
                    .GET().build();
            var res = http.send(req, HttpResponse.BodyHandlers.ofString());
            if (res.statusCode() != 200) {
                log.warn("capacity.monitoring.http project={} status={} body={}", projectId, res.statusCode(), snippet(res.body()));
                return null;
            }
            JsonNode series = json.readTree(res.body()).path("timeSeries");
            if (!series.isArray() || series.isEmpty()) return null;
            boolean isSum = "REDUCE_SUM".equals(reducer);
            double acc = isSum ? 0.0 : -Double.MAX_VALUE;
            boolean found = false;
            for (JsonNode s : series) {
                for (JsonNode point : s.path("points")) {
                    JsonNode val = point.path("value");
                    double v;
                    if (val.has("int64Value")) v = Double.parseDouble(val.path("int64Value").asText("0"));
                    else if (val.has("doubleValue")) v = val.path("doubleValue").asDouble(0);
                    else continue;
                    found = true;
                    if (isSum) acc += v;
                    else acc = Math.max(acc, v);
                }
            }
            return found ? acc : null;
        } catch (Exception e) {
            log.warn("capacity.monitoring.error project={} type={} msg={}", projectId, e.getClass().getSimpleName(), snippet(e.getMessage()));
            return null;
        }
    }

    static double activeTimeUsToGbSec(long activeTimeUs) {
        return Math.round(((activeTimeUs / 1_000_000.0) * DO_DEFAULT_MEMORY_GB) * 10.0) / 10.0;
    }

    static Integer estimateDaysToLimit(double used, double limit, int dayOfMonth) {
        if (dayOfMonth < 3 || used <= 0 || limit <= 0) return null;
        double remaining = limit - used;
        if (remaining <= 0) return 0;
        double dailyRate = used / dayOfMonth;
        if (dailyRate <= 0) return null;
        int days = (int) Math.ceil(remaining / dailyRate);
        return days > 365 ? null : days;
    }

    static List<String> evaluateAlertIds(long cloudRun5xx, long workersReq, long workersErr, long deadLetters24h, long drive5xx, long deferMinutes) {
        List<String> ids = new ArrayList<>();
        if (cloudRun5xx > 0) ids.add("cloud-run-5xx");
        if (workersReq > 0 && workersErr > 0 && (workersErr * 100.0 / workersReq) >= 1.0) ids.add("workers-errors");
        if (deadLetters24h > 0) ids.add("ingest-dead-letters");
        if (drive5xx > 0 || deferMinutes > 15) ids.add("drive-errors");
        return ids;
    }

    private static Instant clamp30d(Instant start, Instant now) {
        Instant maxStart = now.minus(Duration.ofDays(30));
        return start.isBefore(maxStart) ? maxStart : start;
    }

    private static double round1(double v) { return Math.round(v * 10.0) / 10.0; }
    private static double round2(double v) { return Math.round(v * 100.0) / 100.0; }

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
                    if (m.has("daysToLimit") && !m.path("daysToLimit").isNull()) {
                        node.put("daysToLimit", m.path("daysToLimit").asInt());
                    }
                }
            }
        }
    }

    static String formatDurationMs(Double ms) {
        if (ms == null) return "—";
        if (ms >= 1000.0) return String.format(Locale.ROOT, "%.1fs", ms / 1000.0);
        return String.format(Locale.ROOT, "%.0fms", ms);
    }

    private static double pct(double used, double limit) {
        if (limit <= 0) return 0.0;
        return Math.min(100.0, Math.round((used / limit) * 1000.0) / 10.0);
    }

    private static String encode(String value) {
        return URLEncoder.encode(value, StandardCharsets.UTF_8);
    }

    private ObjectNode meter(String en, String ar, String kind, double pct, String used, String limit,
                             Integer daysToLimit, String source, String srcEn, String srcAr) {
        ObjectNode m = json.createObjectNode()
                .put("labelEn", en).put("labelAr", ar).put("limitKind", kind)
                .put("pct", pct).put("usedText", used).put("limitText", limit)
                .put("source", source).put("sourceLabelEn", srcEn).put("sourceLabelAr", srcAr);
        if (daysToLimit != null) m.put("daysToLimit", daysToLimit);
        return m;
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
