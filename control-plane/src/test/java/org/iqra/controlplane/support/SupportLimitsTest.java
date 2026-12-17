package org.iqra.controlplane.support;

import static org.junit.jupiter.api.Assertions.assertEquals;

import java.time.Instant;
import java.util.List;
import org.junit.jupiter.api.Test;

class SupportLimitsTest {
    private final SupportTickets.Limits limits = new SupportTickets.Limits(60, 3, 5);
    private final Instant now = Instant.parse("2026-12-14T20:00:00Z");

    @Test
    void computesTheLatestBlockingWindow() {
        var history = List.of(now.minusSeconds(10), now.minusSeconds(80), now.minusSeconds(90),
                now.minusSeconds(5400), now.minusSeconds(7200));
        assertEquals(now.plusSeconds(79200), limits.retryAt(now, history));
        assertEquals(now.plusSeconds(3510), limits.retryAt(now, history.subList(0, 3)));
        assertEquals(now.plusSeconds(50), limits.retryAt(now, history.subList(0, 1)));
    }

    @Test
    void acceptsAtTheExactWindowBoundary() {
        assertEquals(now, limits.retryAt(now, List.of(now.minusSeconds(60))));
        assertEquals(now, limits.retryAt(now, List.of(now.minusSeconds(60), now.minusSeconds(90), now.minusSeconds(3600))));
        assertEquals(now, limits.retryAt(now, List.of(now.minusSeconds(60), now.minusSeconds(90), now.minusSeconds(3600),
                now.minusSeconds(7200), now.minusSeconds(86400))));
    }
}
