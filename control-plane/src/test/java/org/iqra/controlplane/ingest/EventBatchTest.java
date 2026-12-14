package org.iqra.controlplane.ingest;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.nio.charset.StandardCharsets;
import org.junit.jupiter.api.Test;

class EventBatchTest {
    private final EventBatch parser = new EventBatch(new ObjectMapper());

    @Test
    void classifiesInvalidSiblingsWithoutKeepingTheirPayloads() {
        var result = parser.parse(bytes("""
                {"messages":[
                  {"id":"01KBVTHY000000000000000001","v":1,"kind":"account.created","at":0,
                   "rk":"fixture","accountId":"d3e70879-0f3e-4356-9a32-d84e24f22fb3",
                   "email":"reader@example.com","createdAt":0,"plan":"free","installHash":"fixture","netHash":null},
                  {"id":"01KBVTHY000000000000000002","v":1,"kind":"account.created","at":0,
                   "rk":"fixture","accountId":"invalid-uuid","email":"reader@example.com",
                   "createdAt":0,"plan":"free","installHash":"fixture","netHash":null},
                  {"id":"sensitive-example","kind":"untrusted-kind","body":"fixture payload"}
                ]}
                """));
        assertEquals(1, result.events().size());
        assertEquals("schema_validation", result.invalid().getFirst().reason());
        assertEquals("01KBVTHY000000000000000002", result.invalid().getFirst().id());
        assertEquals(1, result.invalid().getFirst().index());
        assertNull(result.invalid().getLast().id());
        assertNull(result.invalid().getLast().kind());
    }

    @Test
    void rejectsAmbiguousOrUnboundedEnvelopes() {
        for (String malformed : new String[] {
                "{", "{\"messages\":[]}", "{\"messages\":[null],\"messages\":[null]}",
                "{\"messages\":[null]}[]", "{\"messages\":[null],\"extra\":1}",
                "{\"messages\":[" + "null,".repeat(100) + "null]}"
        }) {
            assertThrows(EventBatch.InvalidBatch.class, () -> parser.parse(bytes(malformed)));
        }
    }

    private static byte[] bytes(String body) {
        return body.getBytes(StandardCharsets.UTF_8);
    }
}
