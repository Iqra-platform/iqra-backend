package org.iqra.controlplane.campaign;

import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.ObjectReader;
import jakarta.servlet.http.HttpServletRequest;
import java.io.IOException;
import java.time.OffsetDateTime;
import java.time.format.DateTimeParseException;
import java.util.Map;
import java.util.UUID;
import org.springframework.context.annotation.Profile;
import org.springframework.dao.DataAccessException;
import org.springframework.http.CacheControl;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.transaction.TransactionException;
import org.springframework.web.bind.annotation.*;

@RestController
@Profile("service")
class CampaignController {
    private static final int MAX_DRAFT_BODY = 8192;
    private final CampaignDrafts campaigns;
    private final CampaignDelivery delivery;
    private final ObjectReader reader;

    CampaignController(CampaignDrafts campaigns, CampaignDelivery delivery, ObjectMapper json) {
        this.campaigns = campaigns;
        this.delivery = delivery;
        reader = json.reader().with(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES)
                .with(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
                .without(DeserializationFeature.ACCEPT_FLOAT_AS_INT)
                .with(JsonParser.Feature.STRICT_DUPLICATE_DETECTION);
    }

    @GetMapping("/admin/campaigns")
    ResponseEntity<?> list(HttpServletRequest request, @RequestParam(required = false) String cursor,
                           @RequestParam(defaultValue = "20") int limit) {
        if (!owner(request)) return reject(403, "feature_disabled");
        if (limit < 1 || limit > 50) throw new CampaignInput.Invalid();
        return result(200, campaigns.list(cursor(cursor), limit));
    }

    @PostMapping(path = "/admin/campaigns", consumes = MediaType.APPLICATION_JSON_VALUE)
    ResponseEntity<?> create(HttpServletRequest request) throws IOException {
        if (!owner(request)) return reject(403, "feature_disabled");
        var keys = request.getHeaders("Idempotency-Key");
        if (!keys.hasMoreElements()) throw new CampaignInput.Invalid();
        String key = keys.nextElement();
        if (keys.hasMoreElements() || !key.matches("[A-Za-z0-9_-]{1,128}")) throw new CampaignInput.Invalid();
        var input = body(request, CampaignInput.class);
        return result(201, campaigns.create(actor(request), key, input.normalized()));
    }

    @PutMapping(path = "/admin/campaigns/{id}", consumes = MediaType.APPLICATION_JSON_VALUE)
    ResponseEntity<?> update(@PathVariable UUID id, HttpServletRequest request) throws IOException {
        if (!owner(request)) return reject(403, "feature_disabled");
        var input = body(request, CampaignInput.class);
        return result(200, campaigns.update(id, actor(request), input.normalized()));
    }

    @PostMapping(path = "/admin/campaigns/{id}/preview", consumes = MediaType.APPLICATION_JSON_VALUE)
    ResponseEntity<?> preview(@PathVariable UUID id, HttpServletRequest request) throws IOException {
        if (!owner(request)) return reject(403, "feature_disabled");
        var input = body(request, CampaignInput.Preview.class);
        if (input.revision() == null || input.revision() < 1) throw new CampaignInput.Invalid();
        return result(200, delivery.preview(id, input.revision(), actor(request)));
    }

    @PostMapping(path = "/admin/campaigns/{id}/send", consumes = MediaType.APPLICATION_JSON_VALUE)
    ResponseEntity<?> send(@PathVariable UUID id, HttpServletRequest request) throws IOException {
        if (!owner(request)) return reject(403, "feature_disabled");
        var input = body(request, JsonNode.class);
        var revision = input.path("revision");
        var confirmation = input.path("confirmation");
        var confirmAll = input.path("confirmAll");
        if (!input.isObject() || input.size() != 3 || !revision.isIntegralNumber() || !revision.canConvertToLong()
                || revision.asLong() < 1 || !confirmation.isTextual() || !confirmAll.isBoolean()) {
            throw new CampaignInput.Invalid();
        }
        UUID token;
        try {
            token = UUID.fromString(confirmation.asText());
            if (!token.toString().equalsIgnoreCase(confirmation.asText())) throw new CampaignInput.Invalid();
        } catch (IllegalArgumentException failure) {
            throw new CampaignInput.Invalid();
        }
        return result(200, delivery.send(id, revision.asLong(), token, confirmAll.asBoolean(), actor(request)));
    }

    private <T> T body(HttpServletRequest request, Class<T> type) throws IOException {
        if (request.getContentLengthLong() > MAX_DRAFT_BODY) throw new TooLarge();
        byte[] bytes = request.getInputStream().readNBytes(MAX_DRAFT_BODY + 1);
        if (bytes.length > MAX_DRAFT_BODY) throw new TooLarge();
        try {
            T value = reader.forType(type).readValue(bytes);
            if (value != null) return value;
        } catch (JsonProcessingException ignored) {
            // Invalid request details are private.
        }
        throw new CampaignInput.Invalid();
    }

    private static boolean owner(HttpServletRequest request) {
        return "owner".equals(request.getAttribute("iqra.admin.role"));
    }

    private static String actor(HttpServletRequest request) {
        return (String) request.getAttribute("iqra.admin.email");
    }

    private static CampaignDrafts.Cursor cursor(String cursor) {
        if (cursor == null) return null;
        if (cursor.length() > 128) throw new CampaignInput.Invalid();
        var fields = cursor.split("/", -1);
        if (fields.length != 2) throw new CampaignInput.Invalid();
        try {
            return new CampaignDrafts.Cursor(OffsetDateTime.parse(fields[0]), UUID.fromString(fields[1]));
        } catch (IllegalArgumentException | DateTimeParseException ignored) {
            throw new CampaignInput.Invalid();
        }
    }

    @ExceptionHandler(CampaignInput.Disabled.class)
    ResponseEntity<?> disabled() { return reject(403, "feature_disabled"); }

    @ExceptionHandler(CampaignInput.Invalid.class)
    ResponseEntity<?> invalid() { return reject(422, "invalid_campaign"); }

    @ExceptionHandler(CampaignInput.Conflict.class)
    ResponseEntity<?> conflict() { return reject(409, "campaign_conflict"); }

    @ExceptionHandler(CampaignInput.Missing.class)
    ResponseEntity<?> missing() { return reject(404, "not_found"); }

    @ExceptionHandler(TooLarge.class)
    ResponseEntity<?> oversize() { return reject(413, "too_large"); }

    @ExceptionHandler({DataAccessException.class, TransactionException.class})
    ResponseEntity<?> unavailable() { return reject(503, "busy"); }

    private static ResponseEntity<?> reject(int status, String code) {
        return result(status, Map.of("error", code, "message", code));
    }

    private static ResponseEntity<?> result(int status, Object body) {
        return ResponseEntity.status(status).cacheControl(CacheControl.noStore()).body(body);
    }

    private static final class TooLarge extends RuntimeException {}
}
