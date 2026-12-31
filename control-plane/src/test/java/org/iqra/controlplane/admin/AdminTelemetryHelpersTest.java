package org.iqra.controlplane.admin;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.util.List;
import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.*;

class AdminTelemetryHelpersTest {
    private final ObjectMapper json = new ObjectMapper();

    @Test
    void activeTimeConvertsToGbSeconds() {
        // 8 seconds at 128 MB (0.125 GB) = 1.0 GB-s
        assertEquals(1.0, AdminCapacityController.activeTimeUsToGbSec(8_000_000L));
        assertEquals(0.0, AdminCapacityController.activeTimeUsToGbSec(0L));
    }

    @Test
    void daysToLimitRespectsEarlyMonthAndZeroUsage() {
        assertNull(AdminCapacityController.estimateDaysToLimit(50, 100, 2));
        assertNull(AdminCapacityController.estimateDaysToLimit(0, 100, 10));
        assertEquals(0, AdminCapacityController.estimateDaysToLimit(120, 100, 10));
        // 25 used by day 10 -> 2.5/day, remaining 75 -> 30 days
        assertEquals(30, AdminCapacityController.estimateDaysToLimit(25, 100, 10));
        // Too far out (> 365 days) -> null
        assertNull(AdminCapacityController.estimateDaysToLimit(1, 1000, 10));
    }

    @Test
    void evaluateAlertIdsFlagsActionableConditionsOnly() {
        assertTrue(AdminCapacityController.evaluateAlertIds(0, 1000, 5, 0, 0, 10).isEmpty());
        List<String> alerts = AdminCapacityController.evaluateAlertIds(3, 100, 2, 4, 0, 20);
        assertEquals(List.of("cloud-run-5xx", "workers-errors", "ingest-dead-letters", "drive-errors"), alerts);
    }

    @Test
    void formatGaDateFormatsYyyyMmDd() {
        assertEquals("2026-12-31", AdminGa4Controller.formatGaDate("20261231"));
        assertEquals("2026-12-31", AdminGa4Controller.formatGaDate("2026-12-31"));
        assertEquals("", AdminGa4Controller.formatGaDate(null));
    }

    @Test
    void mergeOperationsCalculatesSuccessRateAndSortsReasons() throws Exception {
        var attempts = json.readTree("""
                {"rows":[
                  {"dimensionValues":[{"value":"sync"}],"metricValues":[{"value":"100"}]},
                  {"dimensionValues":[{"value":"book_open"}],"metricValues":[{"value":"200"}]}
                ]}
                """);
        var failures = json.readTree("""
                {"rows":[
                  {"dimensionValues":[{"value":"sync"},{"value":"timeout"}],"metricValues":[{"value":"8"}]},
                  {"dimensionValues":[{"value":"sync"},{"value":"offline"}],"metricValues":[{"value":"2"}]},
                  {"dimensionValues":[{"value":"book_open"},{"value":"failed"}],"metricValues":[{"value":"2"}]}
                ]}
                """);
        var merged = AdminGa4Controller.mergeOperations(attempts, failures);
        assertEquals(2, merged.size());
        assertEquals("sync", merged.getFirst().operation());
        assertEquals(100, merged.getFirst().attempts());
        assertEquals(10, merged.getFirst().failures());
        assertEquals(90.0, merged.getFirst().successRatePct());
        assertEquals("timeout", merged.getFirst().topReasons().getFirst().reason());
        assertEquals(8, merged.getFirst().topReasons().getFirst().count());

        assertEquals("book_open", merged.get(1).operation());
        assertEquals(99.0, merged.get(1).successRatePct());
    }
}
