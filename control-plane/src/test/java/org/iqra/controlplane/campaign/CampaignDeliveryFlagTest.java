package org.iqra.controlplane.campaign;

import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;

import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;

class CampaignDeliveryFlagTest {
    @Test
    void refusesToReadOrTouchAccountsWhenDeliveryIsDisabled() {
        var db = mock(JdbcTemplate.class);
        var drafts = mock(CampaignDrafts.class);
        var delivery = new CampaignDelivery(db, drafts, false, 200);
        assertThrows(CampaignInput.Disabled.class,
                () -> delivery.send(UUID.randomUUID(), 1, UUID.randomUUID(), true, "owner@example.test"));
        verifyNoInteractions(db, drafts);
    }

    @Test
    void rejectsCapsOutsideTheSafeWindow() {
        var db = mock(JdbcTemplate.class);
        var drafts = mock(CampaignDrafts.class);
        assertThrows(IllegalArgumentException.class, () -> new CampaignDelivery(db, drafts, true, 0));
        assertThrows(IllegalArgumentException.class, () -> new CampaignDelivery(db, drafts, true, 201));
    }
}
