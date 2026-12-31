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

    @Test
    void mergeOperationsV2HandlesSyncAutoFailuresOnlyAndLegacyMerge() throws Exception {
        var v2 = json.readTree("""
                {"rows":[
                  {"dimensionValues":[{"value":"sync_manual"},{"value":"ok"},{"value":"(not set)"}],"metricValues":[{"value":"18"}]},
                  {"dimensionValues":[{"value":"sync_manual"},{"value":"fail"},{"value":"timeout"}],"metricValues":[{"value":"2"}]},
                  {"dimensionValues":[{"value":"sync_auto"},{"value":"fail"},{"value":"offline"}],"metricValues":[{"value":"5"}]}
                ]}
                """);
        var legacyAttempts = json.readTree("""
                {"rows":[
                  {"dimensionValues":[{"value":"download"}],"metricValues":[{"value":"10"}]}
                ]}
                """);
        var merged = AdminGa4Controller.mergeOperationsV2(v2, legacyAttempts, null);
        assertEquals(3, merged.size());
        var syncAuto = merged.stream().filter(o -> "sync_auto".equals(o.operation())).findFirst().orElseThrow();
        assertEquals(0, syncAuto.attempts());
        assertEquals(5, syncAuto.failures());
        assertNull(syncAuto.successRatePct());
        assertEquals("offline", syncAuto.topReasons().getFirst().reason());

        var syncManual = merged.stream().filter(o -> "sync_manual".equals(o.operation())).findFirst().orElseThrow();
        assertEquals(20, syncManual.attempts());
        assertEquals(2, syncManual.failures());
        assertEquals(90.0, syncManual.successRatePct());
    }

    @Test
    void buildActivationFunnelOrdersStepsCanonically() throws Exception {
        var data = json.readTree("""
                {"rows":[
                  {"dimensionValues":[{"value":"first_book_opened"}],"metricValues":[{"value":"4"}]},
                  {"dimensionValues":[{"value":"sign_in"}],"metricValues":[{"value":"10"}]}
                ]}
                """);
        var funnel = AdminGa4Controller.buildActivationFunnel(data);
        assertEquals(5, funnel.size());
        assertEquals("sign_in", funnel.getFirst().step());
        assertEquals(10, funnel.getFirst().users());
        assertEquals("drive_connected", funnel.get(1).step());
        assertEquals(0, funnel.get(1).users());
        assertEquals("first_book_opened", funnel.get(3).step());
        assertEquals(4, funnel.get(3).users());
    }
}
