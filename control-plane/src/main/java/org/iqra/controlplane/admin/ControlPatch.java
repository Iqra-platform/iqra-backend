package org.iqra.controlplane.admin;

import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.io.IOException;
import java.util.Set;

final class ControlPatch {
    private static final Set<String> PLANS = Set.of("free", "subscriber");
    private static final Set<String> FIELDS = Set.of("reason", "switches", "limits");
    private final ObjectMapper json;
    private final JsonNode catalog;

    record Change(String reason, ObjectNode switches, ObjectNode limits) {}
    static final class InvalidPatch extends RuntimeException {}

    ControlPatch(ObjectMapper json) {
        this.json = json.copy().enable(JsonParser.Feature.STRICT_DUPLICATE_DETECTION)
                .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS);
        try (var input = getClass().getResourceAsStream("/limits-catalog.json")) {
            if (input == null) throw new IllegalStateException("Missing Iqra limits catalog");
            catalog = this.json.readTree(input);
        } catch (IOException error) {
            throw new IllegalStateException("Cannot read Iqra limits catalog", error);
        }
    }

    Change parse(byte[] raw) {
        JsonNode value;
        try {
            value = json.readTree(raw);
        } catch (IOException ignored) {
            throw new InvalidPatch();
        }
        if (value == null || !value.isObject()) throw new InvalidPatch();
        value.fieldNames().forEachRemaining(name -> { if (!FIELDS.contains(name)) throw new InvalidPatch(); });
        String reason = value.path("reason").textValue();
        if (reason == null || reason.isBlank() || reason.length() > 2000) throw new InvalidPatch();
        ObjectNode switches = object(value, "switches");
        ObjectNode limits = object(value, "limits");
        switches.properties().forEach(entry -> {
            if (!"boolean".equals(catalog.path(entry.getKey()).path("type").asText())
                    || !entry.getValue().isBoolean()) throw new InvalidPatch();
        });
        limits.properties().forEach(plan -> {
            if (!PLANS.contains(plan.getKey()) || !plan.getValue().isObject()) throw new InvalidPatch();
            plan.getValue().properties().forEach(entry -> {
                if (!valid(catalog.get(entry.getKey()), entry.getValue())) throw new InvalidPatch();
            });
        });
        if (switches.isEmpty() && PLANS.stream().allMatch(plan -> limits.path(plan).isEmpty())) throw new InvalidPatch();
        return new Change(reason.strip(), switches, limits);
    }

    ObjectNode withoutRetiredReadingLimits(ObjectNode current) {
        ObjectNode next = current.deepCopy();
        if (next.get("limits") instanceof ObjectNode plans) {
            plans.properties().forEach(plan -> {
                if (plan.getValue() instanceof ObjectNode values) {
                    values.properties().stream().map(java.util.Map.Entry::getKey)
                            .filter(key -> key.startsWith("readingSync.")).toList().forEach(values::remove);
                }
            });
        }
        return next;
    }

    ObjectNode apply(ObjectNode current, Change change) {
        ObjectNode next = withoutRetiredReadingLimits(current);
        ((ObjectNode) next.get("switches")).setAll(change.switches());
        var plans = (ObjectNode) next.get("limits");
        for (String plan : PLANS) {
            if (change.limits().get(plan) instanceof ObjectNode overrides) {
                ((ObjectNode) plans.get(plan)).setAll(overrides);
            }
        }
        return next;
    }

    boolean isPlanLimit(String key) {
        var definition = catalog.get(key);
        return definition != null && !"boolean".equals(definition.path("type").asText());
    }

    ObjectNode defaultPlanLimits(String code) {
        var result = json.createObjectNode();
        catalog.properties().forEach(entry -> {
            if (isPlanLimit(entry.getKey())) {
                result.set(entry.getKey(), entry.getValue().path("defaults").get(code).deepCopy());
            }
        });
        return result;
    }

    void validatePlanLimits(ObjectNode values) {
        if (values.isEmpty()) throw new InvalidPatch();
        values.properties().forEach(entry -> {
            if (!isPlanLimit(entry.getKey()) || !valid(catalog.get(entry.getKey()), entry.getValue()))
                throw new InvalidPatch();
            if (entry.getValue().isArray()) {
                int previous = 0;
                if (entry.getValue().isEmpty()) throw new InvalidPatch();
                for (var value : entry.getValue()) {
                    if (value.intValue() <= previous) throw new InvalidPatch();
                    previous = value.intValue();
                }
            }
        });
    }

    void validatePlanOrdering(ObjectNode values) {
        if (values.path("governor.deferAt").asDouble() > values.path("governor.essentialAt").asDouble()) {
            throw new InvalidPatch();
        }
    }

    private ObjectNode object(JsonNode parent, String name) {
        if (!parent.has(name)) return json.createObjectNode();
        if (parent.get(name) instanceof ObjectNode object) return object;
        throw new InvalidPatch();
    }

    private static boolean valid(JsonNode definition, JsonNode value) {
        if (definition == null) return false;
        return switch (definition.path("type").asText()) {
            case "boolean" -> value.isBoolean();
            case "integer" -> bounded(definition, value, true);
            case "number" -> bounded(definition, value, false);
            case "integer[]" -> {
                if (!value.isArray()) yield false;
                boolean valid = true;
                for (var item : value) valid &= bounded(definition, item, true);
                yield valid;
            }
            default -> false;
        };
    }

    private static boolean bounded(JsonNode definition, JsonNode value, boolean integer) {
        if (!value.isNumber() || !Double.isFinite(value.doubleValue())) return false;
        var numeric = value.decimalValue();
        return (!integer || numeric.stripTrailingZeros().scale() <= 0)
                && numeric.compareTo(definition.get("min").decimalValue()) >= 0
                && numeric.compareTo(definition.get("max").decimalValue()) <= 0;
    }
}
