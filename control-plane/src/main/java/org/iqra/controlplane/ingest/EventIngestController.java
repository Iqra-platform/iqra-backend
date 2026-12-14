package org.iqra.controlplane.ingest;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.util.Map;
import org.springframework.context.annotation.Profile;
import org.springframework.dao.DataAccessException;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.transaction.TransactionException;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

@RestController
@Profile("service")
class EventIngestController {
    private final EventBatch parser;
    private final EventIngest ingest;

    EventIngestController(ObjectMapper mapper, EventIngest ingest) {
        parser = new EventBatch(mapper);
        this.ingest = ingest;
    }

    @PostMapping(path = "/internal/ingest", consumes = MediaType.APPLICATION_JSON_VALUE)
    ResponseEntity<?> receive(@RequestBody byte[] body) {
        EventBatch.Result batch;
        try {
            batch = parser.parse(body);
        } catch (EventBatch.InvalidBatch ignored) {
            return ResponseEntity.badRequest().body(Map.of("error", "bad_request", "message", "Invalid event envelope"));
        }
        EventIngest.Result result;
        try {
            result = ingest.persist(batch);
        } catch (DataAccessException | TransactionException ignored) {
            return ResponseEntity.status(503).body(Map.of("error", "busy", "message", "Event storage unavailable"));
        }
        if (!result.invalidIndices().isEmpty()) {
            return ResponseEntity.badRequest().body(Map.of("error", "bad_request", "message", "Invalid messages",
                    "invalidIndices", result.invalidIndices()));
        }
        return ResponseEntity.ok(Map.of("accepted", result.accepted(), "duplicates", result.duplicates()));
    }
}
