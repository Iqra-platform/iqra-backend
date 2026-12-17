package org.iqra.controlplane.ingest;

import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.networknt.schema.JsonSchema;
import com.networknt.schema.JsonSchemaFactory;
import com.networknt.schema.SchemaValidatorsConfig;
import com.networknt.schema.SpecVersion;
import java.io.IOException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;

final class EventBatch {
    private static final int MAX_MESSAGES = 100;
    private static final Pattern EVENT_ID = Pattern.compile("[0-7][0-9A-HJKMNP-TV-Z]{25}");
    private static final List<String> EVENT_KINDS = List.of("account.created", "account.deleted", "account.state",
            "limit.hit", "abuse.flag", "usage.daily", "governor.daily");

    record Event(int index, String id, String kind, JsonNode data) {}
    record Invalid(int index, String id, String kind, String reason) {}
    record Result(List<Event> events, List<Invalid> invalid) {}
    static final class InvalidBatch extends RuntimeException {}

    private final ObjectMapper strict;
    private final Map<String, JsonSchema> schemas;

    EventBatch(ObjectMapper mapper) {
        strict = mapper.copy().enable(JsonParser.Feature.STRICT_DUPLICATE_DETECTION)
                .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS);
        var factory = JsonSchemaFactory.getInstance(SpecVersion.VersionFlag.V202012);
        var configuration = SchemaValidatorsConfig.builder().formatAssertionsEnabled(true).build();
        var loaded = new HashMap<String, JsonSchema>();
        for (String kind : EVENT_KINDS) {
            try (var schema = EventBatch.class.getResourceAsStream("/gateway-event-schemas/" + kind + ".schema.json")) {
                if (schema == null) throw new IllegalStateException("Missing bundled event schema for " + kind);
                loaded.put(kind, factory.getSchema(strict.readTree(schema), configuration));
            } catch (IOException error) {
                throw new IllegalStateException("Cannot read bundled event schema for " + kind, error);
            }
        }
        schemas = Map.copyOf(loaded);
    }

    Result parse(byte[] body) {
        JsonNode root;
        try {
            root = strict.readTree(body);
        } catch (IOException error) {
            throw new InvalidBatch();
        }
        if (root == null || !root.isObject() || root.size() != 1) throw new InvalidBatch();
        JsonNode messages = root.path("messages");
        if (!messages.isArray() || messages.isEmpty() || messages.size() > MAX_MESSAGES) throw new InvalidBatch();

        var events = new ArrayList<Event>();
        var invalid = new ArrayList<Invalid>();
        for (int index = 0; index < messages.size(); index++) {
            JsonNode message = messages.get(index);
            String kind = message.path("kind").textValue();
            String id = message.path("id").textValue();
            JsonSchema schema = kind == null ? null : schemas.get(kind);
            if (schema != null && schema.validate(message).isEmpty()) {
                events.add(new Event(index, id, kind, message));
            } else {
                invalid.add(new Invalid(index, id != null && EVENT_ID.matcher(id).matches() ? id : null,
                        schema == null ? null : kind, schema == null ? "unknown_kind" : "schema_validation"));
            }
        }
        return new Result(List.copyOf(events), List.copyOf(invalid));
    }
}
