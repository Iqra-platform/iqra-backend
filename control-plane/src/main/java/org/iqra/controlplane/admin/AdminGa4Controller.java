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
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Profile;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@RestController
@Profile("service")
class AdminGa4Controller {
    private static final Logger log = LoggerFactory.getLogger(AdminGa4Controller.class);
    private static final Duration CACHE_TTL = Duration.ofMinutes(15);
    private static final Duration MIN_REFRESH_INTERVAL = Duration.ofSeconds(60);
    private static final List<String> ACTIVATION_ORDER = List.of(
            "sign_in", "drive_connected", "first_book_added", "first_book_opened", "first_annotation");
    private static final Set<String> NON_OPERATION_FEATURES = Set.of(
            "practice", "stats", "highlight", "area_highlight", "review", "edit", "note", "search", "backup_export");

    private static final ExecutorService IO_POOL = Executors.newVirtualThreadPerTaskExecutor();

    private record CachedReport(Instant fetchedAt, Instant expiresAt, JsonNode payload) {}
    record ReportOutcome(JsonNode data, boolean invalidDimension) {}
    record ReasonCount(String reason, long count, long users) {}
    record OperationHealth(String operation, long attempts, long failures, long failedUsers, Double successRatePct, List<ReasonCount> topReasons) {}
    record ActivationStepCount(String step, long users) {}
    record ReadingSummary(long booksAdded, long booksOpened, long milestones, long pdfEvents, long epubEvents) {}

    private final ObjectMapper json;
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(4)).build();
    private final String propertyId;
    private final ConcurrentHashMap<Integer, CachedReport> cache = new ConcurrentHashMap<>();

    AdminGa4Controller(ObjectMapper json, @Value("${GA4_PROPERTY_ID:}") String propertyId) {
        this.json = json;
        this.propertyId = propertyId == null ? "" : propertyId.trim();
    }

    @GetMapping("/admin/analytics/ga4")
    ResponseEntity<JsonNode> report(
            HttpServletRequest request,
            @RequestParam(name = "refresh", defaultValue = "false") boolean forceRefresh,
            @RequestParam(name = "days", defaultValue = "28") int daysParam) {
        Object role = request.getAttribute("iqra.admin.role");
        if (!"owner".equals(role) && !"viewer".equals(role)) {
            throw new ResponseStatusException(HttpStatus.FORBIDDEN);
        }
        if (propertyId.isBlank()) {
            return ResponseEntity.noContent().cacheControl(CacheControl.noStore()).build();
        }
        int days = switch (daysParam) {
            case 1, 7, 28, 90 -> daysParam;
            default -> 28;
        };
        String startDate = days == 1 ? "today" : (days + "daysAgo");
        String trendStartDate = days <= 7 ? "7daysAgo" : (days <= 28 ? "14daysAgo" : "30daysAgo");

        Instant now = Instant.now();
        CachedReport existing = cache.get(days);
        if (existing != null) {
            boolean fresh = existing.expiresAt().isAfter(now);
            boolean withinCooldown = existing.fetchedAt().plus(MIN_REFRESH_INTERVAL).isAfter(now);
            if ((fresh && !forceRefresh) || (forceRefresh && withinCooldown)) {
                return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(existing.payload());
            }
        }

        String token = fetchScopedAccessToken();
        if (token == null) {
            log.warn("ga4.token.unavailable propertyId={}", propertyId);
            throw new ResponseStatusException(HttpStatus.BAD_GATEWAY);
        }

        // Standard GA4 reports (parallel). DAU/WAU/MAU always reflect true 1d/7d/28d definitions.
        var summaryF = CompletableFuture.supplyAsync(() -> runReport(token, """
                {"dateRanges":[{"startDate":"%s","endDate":"today"}],
                 "metrics":[{"name":"activeUsers"},{"name":"newUsers"},{"name":"sessions"},
                            {"name":"engagedSessions"},{"name":"engagementRate"},
                            {"name":"averageSessionDuration"},{"name":"screenPageViews"}]}
                """.formatted(startDate)), IO_POOL);
        var active7F = CompletableFuture.supplyAsync(() -> runReport(token, """
                {"dateRanges":[{"startDate":"7daysAgo","endDate":"today"}],
                 "metrics":[{"name":"activeUsers"}]}
                """), IO_POOL);
        var active1F = CompletableFuture.supplyAsync(() -> runReport(token, """
                {"dateRanges":[{"startDate":"today","endDate":"today"}],
                 "metrics":[{"name":"activeUsers"}]}
                """), IO_POOL);
        var active28F = days == 28
                ? CompletableFuture.<JsonNode>completedFuture(null)
                : CompletableFuture.supplyAsync(() -> runReport(token, """
                        {"dateRanges":[{"startDate":"28daysAgo","endDate":"today"}],
                         "metrics":[{"name":"activeUsers"}]}
                        """), IO_POOL);
        var eventsF = CompletableFuture.supplyAsync(() -> runReport(token, """
                {"dateRanges":[{"startDate":"%s","endDate":"today"}],
                 "dimensions":[{"name":"eventName"}],
                 "metrics":[{"name":"eventCount"}],
                 "limit":12,
                 "orderBys":[{"metric":{"metricName":"eventCount"},"desc":true}]}
                """.formatted(startDate)), IO_POOL);
        var countriesF = CompletableFuture.supplyAsync(() -> runReport(token, """
                {"dateRanges":[{"startDate":"%s","endDate":"today"}],
                 "dimensions":[{"name":"country"}],
                 "metrics":[{"name":"activeUsers"}],
                 "limit":8,
                 "orderBys":[{"metric":{"metricName":"activeUsers"},"desc":true}]}
                """.formatted(startDate)), IO_POOL);
        var newVsRetF = CompletableFuture.supplyAsync(() -> runReport(token, """
                {"dateRanges":[{"startDate":"%s","endDate":"today"}],
                 "dimensions":[{"name":"newVsReturning"}],
                 "metrics":[{"name":"activeUsers"}]}
                """.formatted(startDate)), IO_POOL);
        var dailyTrendF = CompletableFuture.supplyAsync(() -> runReport(token, """
                {"dateRanges":[{"startDate":"%s","endDate":"today"}],
                 "dimensions":[{"name":"date"}],
                 "metrics":[{"name":"activeUsers"},{"name":"sessions"}],
                 "orderBys":[{"dimension":{"dimensionName":"date"},"desc":false}]}
                """.formatted(trendStartDate)), IO_POOL);
        var osF = CompletableFuture.supplyAsync(() -> runReport(token, """
                {"dateRanges":[{"startDate":"%s","endDate":"today"}],
                 "dimensions":[{"name":"operatingSystem"}],
                 "metrics":[{"name":"activeUsers"}],
                 "limit":8,
                 "orderBys":[{"metric":{"metricName":"activeUsers"},"desc":true}]}
                """.formatted(startDate)), IO_POOL);

        // Optional Iqra custom-dimension reports (v2 + legacy v1 merged for smooth transition)
        var userStatesF = CompletableFuture.supplyAsync(() -> runReportChecked(token, """
                {"dateRanges":[{"startDate":"%s","endDate":"today"}],
                 "dimensions":[{"name":"customEvent:user_state"}],
                 "metrics":[{"name":"activeUsers"}],
                 "limit":5}
                """.formatted(startDate)), IO_POOL);
        var activationF = CompletableFuture.supplyAsync(() -> runReportChecked(token, """
                {"dateRanges":[{"startDate":"%s","endDate":"today"}],
                 "dimensions":[{"name":"customEvent:step"}],
                 "metrics":[{"name":"activeUsers"}],
                 "dimensionFilter":{"filter":{"fieldName":"eventName","stringFilter":{"value":"iqra_activation"}}},
                 "limit":10}
                """.formatted(startDate)), IO_POOL);
        var readingF = CompletableFuture.supplyAsync(() -> runReportChecked(token, """
                {"dateRanges":[{"startDate":"%s","endDate":"today"}],
                 "dimensions":[{"name":"customEvent:action"},{"name":"customEvent:format"}],
                 "metrics":[{"name":"eventCount"},{"name":"activeUsers"}],
                 "dimensionFilter":{"filter":{"fieldName":"eventName","stringFilter":{"value":"iqra_reading"}}},
                 "limit":20}
                """.formatted(startDate)), IO_POOL);
        var opsV2F = CompletableFuture.supplyAsync(() -> runReportChecked(token, """
                {"dateRanges":[{"startDate":"%s","endDate":"today"}],
                 "dimensions":[{"name":"customEvent:operation"},{"name":"customEvent:outcome"},{"name":"customEvent:reason"}],
                 "metrics":[{"name":"eventCount"},{"name":"activeUsers"}],
                 "dimensionFilter":{"filter":{"fieldName":"eventName","stringFilter":{"value":"iqra_operation"}}},
                 "limit":100}
                """.formatted(startDate)), IO_POOL);
        var attemptsF = CompletableFuture.supplyAsync(() -> runReportChecked(token, """
                {"dateRanges":[{"startDate":"%s","endDate":"today"}],
                 "dimensions":[{"name":"customEvent:operation"}],
                 "metrics":[{"name":"eventCount"},{"name":"activeUsers"}],
                 "dimensionFilter":{"filter":{"fieldName":"eventName","stringFilter":{"value":"iqra_attempt"}}},
                 "limit":25}
                """.formatted(startDate)), IO_POOL);
        var failuresF = CompletableFuture.supplyAsync(() -> runReportChecked(token, """
                {"dateRanges":[{"startDate":"%s","endDate":"today"}],
                 "dimensions":[{"name":"customEvent:operation"},{"name":"customEvent:reason"}],
                 "metrics":[{"name":"eventCount"},{"name":"activeUsers"}],
                 "dimensionFilter":{"filter":{"fieldName":"eventName","stringFilter":{"value":"iqra_failure"}}},
                 "limit":50}
                """.formatted(startDate)), IO_POOL);
        var featuresF = CompletableFuture.supplyAsync(() -> runReportChecked(token, """
                {"dateRanges":[{"startDate":"%s","endDate":"today"}],
                 "dimensions":[{"name":"customEvent:feature"}],
                 "metrics":[{"name":"eventCount"},{"name":"activeUsers"}],
                 "dimensionFilter":{"filter":{"fieldName":"eventName","stringFilter":{"value":"iqra_feature"}}},
                 "limit":15,
                 "orderBys":[{"metric":{"metricName":"activeUsers"},"desc":true}]}
                """.formatted(startDate)), IO_POOL);
        var surfacesF = CompletableFuture.supplyAsync(() -> runReportChecked(token, """
                {"dateRanges":[{"startDate":"%s","endDate":"today"}],
                 "dimensions":[{"name":"customEvent:app_surface"}],
                 "metrics":[{"name":"activeUsers"}],
                 "limit":6,
                 "orderBys":[{"metric":{"metricName":"activeUsers"},"desc":true}]}
                """.formatted(startDate)), IO_POOL);
        var versionsF = CompletableFuture.supplyAsync(() -> runReportChecked(token, """
                {"dateRanges":[{"startDate":"%s","endDate":"today"}],
                 "dimensions":[{"name":"customEvent:iqra_version"}],
                 "metrics":[{"name":"activeUsers"}],
                 "limit":10,
                 "orderBys":[{"metric":{"metricName":"activeUsers"},"desc":true}]}
                """.formatted(startDate)), IO_POOL);
        var deliveryF = CompletableFuture.supplyAsync(() -> runReportChecked(token, """
                {"dateRanges":[{"startDate":"%s","endDate":"today"}],
                 "dimensions":[{"name":"customEvent:delivery_mode"}],
                 "metrics":[{"name":"eventCount"}],
                 "limit":5}
                """.formatted(startDate)), IO_POOL);

        CompletableFuture.allOf(summaryF, active7F, active1F, active28F, eventsF, countriesF,
                newVsRetF, dailyTrendF, osF, userStatesF, activationF, readingF, opsV2F,
                attemptsF, failuresF, featuresF, surfacesF, versionsF, deliveryF).join();

        JsonNode summaryWindow = summaryF.join();
        if (summaryWindow == null) {
            throw new ResponseStatusException(HttpStatus.BAD_GATEWAY);
        }

        ObjectNode result = json.createObjectNode();
        result.put("generatedAt", now.toString());
        result.put("propertyId", propertyId);
        result.put("windowDays", days);

        long dau = metricLong(active1F.join(), 0);
        long wau = metricLong(active7F.join(), 0);
        JsonNode rowWin = summaryWindow.path("rows").path(0).path("metricValues");
        long mau = days == 28 ? rowWin.path(0).path("value").asLong(0) : metricLong(active28F.join(), 0);
        long returningUsers = 0;
        JsonNode nvr = newVsRetF.join();
        if (nvr != null) {
            for (JsonNode row : nvr.path("rows")) {
                String label = row.path("dimensionValues").path(0).path("value").asText("");
                if ("returning".equalsIgnoreCase(label)) {
                    returningUsers += row.path("metricValues").path(0).path("value").asLong(0);
                }
            }
        }

        ObjectNode summary = result.putObject("summary");
        summary.put("dau", dau);
        summary.put("wau", wau);
        summary.put("mau", mau);
        summary.put("stickinessPct", mau > 0 ? Math.round((dau * 1000.0) / mau) / 10.0 : 0.0);
        summary.put("newUsers28d", rowWin.path(1).path("value").asLong(0));
        summary.put("returningUsers28d", returningUsers);
        summary.put("sessions28d", rowWin.path(2).path("value").asLong(0));
        summary.put("engagedSessions28d", rowWin.path(3).path("value").asLong(0));
        summary.put("engagementRate", rowWin.path(4).path("value").asDouble(0));
        summary.put("avgSessionSec", rowWin.path(5).path("value").asDouble(0));
        summary.put("pageViews28d", rowWin.path(6).path("value").asLong(0));

        ArrayNode topEvents = result.putArray("topEvents");
        JsonNode events = eventsF.join();
        if (events != null) {
            for (JsonNode row : events.path("rows")) {
                topEvents.addObject()
                        .put("name", row.path("dimensionValues").path(0).path("value").asText(""))
                        .put("count", row.path("metricValues").path(0).path("value").asLong(0));
            }
        }

        ArrayNode topCountries = result.putArray("topCountries");
        JsonNode countries = countriesF.join();
        if (countries != null) {
            for (JsonNode row : countries.path("rows")) {
                topCountries.addObject()
                        .put("country", row.path("dimensionValues").path(0).path("value").asText(""))
                        .put("activeUsers", row.path("metricValues").path(0).path("value").asLong(0));
            }
        }

        ArrayNode dailyTrend = result.putArray("dailyTrend");
        JsonNode trendNode = dailyTrendF.join();
        if (trendNode != null) {
            for (JsonNode row : trendNode.path("rows")) {
                String rawDate = row.path("dimensionValues").path(0).path("value").asText("");
                dailyTrend.addObject()
                        .put("date", formatGaDate(rawDate))
                        .put("activeUsers", row.path("metricValues").path(0).path("value").asLong(0))
                        .put("sessions", row.path("metricValues").path(1).path("value").asLong(0));
            }
        }

        ArrayNode operatingSystems = result.putArray("operatingSystems");
        JsonNode osNode = osF.join();
        if (osNode != null) {
            for (JsonNode row : osNode.path("rows")) {
                String os = row.path("dimensionValues").path(0).path("value").asText("");
                if (os.isBlank() || "(not set)".equals(os)) continue;
                operatingSystems.addObject()
                        .put("os", os)
                        .put("activeUsers", row.path("metricValues").path(0).path("value").asLong(0));
            }
        }

        // Track unregistered custom dimensions (v2 taxonomy)
        List<String> missingDims = new ArrayList<>();
        ReportOutcome userStatesOut = userStatesF.join();
        ReportOutcome activationOut = activationF.join();
        ReportOutcome readingOut = readingF.join();
        ReportOutcome opsV2Out = opsV2F.join();
        ReportOutcome attemptsOut = attemptsF.join();
        ReportOutcome failuresOut = failuresF.join();
        ReportOutcome featuresOut = featuresF.join();
        ReportOutcome surfacesOut = surfacesF.join();
        ReportOutcome versionsOut = versionsF.join();
        ReportOutcome deliveryOut = deliveryF.join();

        if (attemptsOut.invalidDimension) missingDims.add("operation");
        if (opsV2Out.invalidDimension) missingDims.add("outcome");
        if (failuresOut.invalidDimension) missingDims.add("reason");
        if (featuresOut.invalidDimension) missingDims.add("feature");
        if (activationOut.invalidDimension) missingDims.add("step");
        if (userStatesOut.invalidDimension) missingDims.add("user_state");
        if (surfacesOut.invalidDimension) missingDims.add("app_surface");
        if (versionsOut.invalidDimension) missingDims.add("iqra_version");
        if (deliveryOut.invalidDimension) missingDims.add("delivery_mode");

        ArrayNode userStatesArr = result.putArray("userStates");
        if (userStatesOut.data != null) {
            for (JsonNode row : userStatesOut.data.path("rows")) {
                String st = row.path("dimensionValues").path(0).path("value").asText("");
                if (st.isBlank() || "(not set)".equals(st)) continue;
                userStatesArr.addObject()
                        .put("state", st)
                        .put("activeUsers", row.path("metricValues").path(0).path("value").asLong(0));
            }
        }

        ArrayNode activationArr = result.putArray("activationFunnel");
        for (ActivationStepCount asc : buildActivationFunnel(activationOut.data)) {
            activationArr.addObject().put("step", asc.step).put("users", asc.users);
        }

        if (readingOut.data != null && readingOut.data.path("rows").isArray() && !readingOut.data.path("rows").isEmpty()) {
            ReadingSummary rs = summarizeReading(readingOut.data);
            result.putObject("reading")
                    .put("booksAdded", rs.booksAdded)
                    .put("booksOpened", rs.booksOpened)
                    .put("milestones", rs.milestones)
                    .put("pdfEvents", rs.pdfEvents)
                    .put("epubEvents", rs.epubEvents);
        }

        ArrayNode opsArr = result.putArray("operations");
        List<OperationHealth> ops = mergeOperationsV2(opsV2Out.data, attemptsOut.data, failuresOut.data);
        for (OperationHealth op : ops) {
            ObjectNode on = opsArr.addObject()
                    .put("operation", op.operation)
                    .put("attempts", op.attempts)
                    .put("failures", op.failures)
                    .put("failedUsers", op.failedUsers);
            if (op.successRatePct != null) on.put("successRatePct", op.successRatePct);
            ArrayNode reasonsArr = on.putArray("topReasons");
            for (ReasonCount rc : op.topReasons) {
                ObjectNode rn = reasonsArr.addObject().put("reason", rc.reason).put("count", rc.count);
                if (rc.users > 0) rn.put("users", rc.users);
            }
        }

        ArrayNode featuresArr = result.putArray("features");
        if (featuresOut.data != null) {
            for (JsonNode row : featuresOut.data.path("rows")) {
                String feat = row.path("dimensionValues").path(0).path("value").asText("");
                if (feat.isBlank() || "(not set)".equals(feat)) continue;
                featuresArr.addObject()
                        .put("feature", feat)
                        .put("count", row.path("metricValues").path(0).path("value").asLong(0))
                        .put("users", row.path("metricValues").path(1).path("value").asLong(0));
            }
        }

        ArrayNode surfacesArr = result.putArray("surfaces");
        if (surfacesOut.data != null) {
            for (JsonNode row : surfacesOut.data.path("rows")) {
                String s = row.path("dimensionValues").path(0).path("value").asText("");
                if (s.isBlank() || "(not set)".equals(s)) continue;
                surfacesArr.addObject()
                        .put("surface", s)
                        .put("activeUsers", row.path("metricValues").path(0).path("value").asLong(0));
            }
        }

        ArrayNode versionsArr = result.putArray("versions");
        if (versionsOut.data != null) {
            for (JsonNode row : versionsOut.data.path("rows")) {
                String v = row.path("dimensionValues").path(0).path("value").asText("");
                if (v.isBlank() || "(not set)".equals(v)) continue;
                versionsArr.addObject()
                        .put("version", v)
                        .put("activeUsers", row.path("metricValues").path(0).path("value").asLong(0));
            }
        }

        ArrayNode deliveryArr = result.putArray("deliveryModes");
        if (deliveryOut.data != null) {
            for (JsonNode row : deliveryOut.data.path("rows")) {
                String m = row.path("dimensionValues").path(0).path("value").asText("");
                if (m.isBlank() || "(not set)".equals(m)) continue;
                deliveryArr.addObject()
                        .put("mode", m)
                        .put("count", row.path("metricValues").path(0).path("value").asLong(0));
            }
        }

        result.put("customDimensionsReady", missingDims.isEmpty());
        ArrayNode missingArr = result.putArray("missingCustomDimensions");
        for (String d : missingDims) missingArr.add(d);

        cache.put(days, new CachedReport(now, now.plus(CACHE_TTL), result));
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(result);
    }

    static String formatGaDate(String raw) {
        if (raw != null && raw.length() == 8 && raw.chars().allMatch(Character::isDigit)) {
            return raw.substring(0, 4) + "-" + raw.substring(4, 6) + "-" + raw.substring(6, 8);
        }
        return raw == null ? "" : raw;
    }

    static List<ActivationStepCount> buildActivationFunnel(JsonNode activationData) {
        if (activationData == null) return List.of();
        Map<String, Long> byStep = new LinkedHashMap<>();
        for (JsonNode row : activationData.path("rows")) {
            String step = row.path("dimensionValues").path(0).path("value").asText("");
            if (step.isBlank() || "(not set)".equals(step)) continue;
            byStep.merge(step, row.path("metricValues").path(0).path("value").asLong(0), Long::sum);
        }
        if (byStep.isEmpty()) return List.of();
        List<ActivationStepCount> ordered = new ArrayList<>();
        for (String s : ACTIVATION_ORDER) {
            ordered.add(new ActivationStepCount(s, byStep.getOrDefault(s, 0L)));
        }
        return ordered;
    }

    static ReadingSummary summarizeReading(JsonNode readingData) {
        long added = 0, opened = 0, milestones = 0, pdf = 0, epub = 0;
        if (readingData != null) {
            for (JsonNode row : readingData.path("rows")) {
                String action = row.path("dimensionValues").path(0).path("value").asText("");
                String format = row.path("dimensionValues").path(1).path("value").asText("");
                long count = row.path("metricValues").path(0).path("value").asLong(0);
                if ("book_added".equals(action)) added += count;
                else if ("book_opened".equals(action)) opened += count;
                else if ("milestone".equals(action)) milestones += count;
                if ("pdf".equalsIgnoreCase(format)) pdf += count;
                else if ("epub".equalsIgnoreCase(format)) epub += count;
            }
        }
        return new ReadingSummary(added, opened, milestones, pdf, epub);
    }

    static List<OperationHealth> mergeOperations(JsonNode attemptsData, JsonNode failuresData) {
        return mergeOperationsV2(null, attemptsData, failuresData);
    }

    static List<OperationHealth> mergeOperationsV2(JsonNode opsV2Data, JsonNode legacyAttemptsData, JsonNode legacyFailuresData) {
        Map<String, long[]> counts = new LinkedHashMap<>();
        // [0] = count, [1] = max activeUsers observed on that reason row (conservative non-double-counting)
        Map<String, Map<String, long[]>> reasonsByOp = new LinkedHashMap<>();

        if (opsV2Data != null) {
            for (JsonNode row : opsV2Data.path("rows")) {
                String op = row.path("dimensionValues").path(0).path("value").asText("");
                String outcome = row.path("dimensionValues").path(1).path("value").asText("");
                String reason = row.path("dimensionValues").path(2).path("value").asText("failed");
                if (op.isBlank() || "(not set)".equals(op)) continue;
                long c = row.path("metricValues").path(0).path("value").asLong(0);
                long u = row.path("metricValues").path(1).path("value").asLong(0);
                long[] pair = counts.computeIfAbsent(op, k -> new long[3]);
                if ("ok".equalsIgnoreCase(outcome)) {
                    pair[0] += c;
                } else if ("fail".equalsIgnoreCase(outcome)) {
                    // sync_auto emits failures only so attempts stays 0 (successRatePct = null).
                    if (!"sync_auto".equals(op)) pair[0] += c;
                    pair[1] += c;
                    pair[2] = Math.max(pair[2], u);
                    String normalized = (reason.isBlank() || "(not set)".equals(reason)) ? "failed" : reason;
                    long[] rStat = reasonsByOp.computeIfAbsent(op, k -> new LinkedHashMap<>())
                            .computeIfAbsent(normalized, k -> new long[2]);
                    rStat[0] += c;
                    rStat[1] = Math.max(rStat[1], u);
                }
            }
        }

        if (legacyAttemptsData != null) {
            for (JsonNode row : legacyAttemptsData.path("rows")) {
                String op = row.path("dimensionValues").path(0).path("value").asText("");
                if (op.isBlank() || "(not set)".equals(op)) continue;
                long c = row.path("metricValues").path(0).path("value").asLong(0);
                counts.computeIfAbsent(op, k -> new long[3])[0] += c;
            }
        }
        if (legacyFailuresData != null) {
            for (JsonNode row : legacyFailuresData.path("rows")) {
                String op = row.path("dimensionValues").path(0).path("value").asText("");
                String reason = row.path("dimensionValues").path(1).path("value").asText("failed");
                if (op.isBlank() || "(not set)".equals(op)) continue;
                long c = row.path("metricValues").path(0).path("value").asLong(0);
                long u = row.path("metricValues").path(1).path("value").asLong(0);
                long[] pair = counts.computeIfAbsent(op, k -> new long[3]);
                pair[1] += c;
                pair[2] = Math.max(pair[2], u);
                String normalized = (reason.isBlank() || "(not set)".equals(reason)) ? "failed" : reason;
                long[] rStat = reasonsByOp.computeIfAbsent(op, k -> new LinkedHashMap<>())
                        .computeIfAbsent(normalized, k -> new long[2]);
                rStat[0] += c;
                rStat[1] = Math.max(rStat[1], u);
            }
        }

        List<OperationHealth> out = new ArrayList<>();
        for (var e : counts.entrySet()) {
            String op = e.getKey();
            long attempts = e.getValue()[0];
            long failures = e.getValue()[1];
            long failedUsers = e.getValue()[2];
            // Keep Operations Health focused on real operations; exclude zero-failure legacy UI feature clicks.
            if (failures == 0 && NON_OPERATION_FEATURES.contains(op)) continue;
            Double rate = null;
            if (!"sync_auto".equals(op) && attempts > 0) {
                double ok = Math.max(0.0, attempts - failures);
                rate = Math.round((ok * 1000.0) / attempts) / 10.0;
            }
            List<ReasonCount> topReasons = new ArrayList<>();
            Map<String, long[]> rm = reasonsByOp.get(op);
            if (rm != null) {
                rm.entrySet().stream()
                        .sorted((a, b) -> Long.compare(b.getValue()[0], a.getValue()[0]))
                        .limit(4)
                        .forEach(re -> topReasons.add(new ReasonCount(re.getKey(), re.getValue()[0], re.getValue()[1])));
            }
            out.add(new OperationHealth(op, attempts, failures, failedUsers, rate, topReasons));
        }
        out.sort(Comparator.comparingLong(OperationHealth::failures).reversed()
                .thenComparing(Comparator.comparingLong(OperationHealth::attempts).reversed()));
        return out;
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
        return runReportChecked(token, body).data;
    }

    private ReportOutcome runReportChecked(String token, String body) {
        try {
            String url = "https://analyticsdata.googleapis.com/v1beta/properties/" + propertyId + ":runReport";
            var req = HttpRequest.newBuilder(URI.create(url))
                    .timeout(Duration.ofSeconds(5))
                    .header("Authorization", "Bearer " + token)
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(body)).build();
            var res = http.send(req, HttpResponse.BodyHandlers.ofString());
            if (res.statusCode() == 400 && res.body() != null && res.body().contains("not a valid dimension")) {
                return new ReportOutcome(null, true);
            }
            if (res.statusCode() != 200) {
                log.warn("ga4.report.http propertyId={} status={} body={}", propertyId, res.statusCode(), snippet(res.body()));
                return new ReportOutcome(null, false);
            }
            return new ReportOutcome(json.readTree(res.body()), false);
        } catch (Exception e) {
            log.warn("ga4.report.error propertyId={} type={} msg={}", propertyId, e.getClass().getSimpleName(), snippet(e.getMessage()));
            return new ReportOutcome(null, false);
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
