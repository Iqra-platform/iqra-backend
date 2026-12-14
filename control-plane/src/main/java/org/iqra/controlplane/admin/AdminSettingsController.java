package org.iqra.controlplane.admin;

import java.util.Map;
import org.springframework.context.annotation.Profile;
import org.springframework.dao.DataAccessException;
import org.springframework.http.CacheControl;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.transaction.TransactionException;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestAttribute;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

@RestController
@Profile("service")
class AdminSettingsController {
    private final AdminSettings settings;

    AdminSettingsController(AdminSettings settings) {
        this.settings = settings;
    }

    @GetMapping("/admin/switches")
    ResponseEntity<?> get() {
        try {
            return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(settings.get());
        } catch (DataAccessException error) {
            return error(503, "busy", "Settings storage unavailable");
        }
    }

    @PutMapping(path = "/admin/switches", consumes = MediaType.APPLICATION_JSON_VALUE)
    ResponseEntity<?> put(@RequestAttribute("iqra.admin.email") String actor,
                          @RequestAttribute("iqra.admin.role") String role,
                          @RequestBody byte[] change) {
        if (!"owner".equals(role)) return error(403, "feature_disabled", "Owner permission required");
        try {
            return switch (settings.save(actor, change)) {
                case APPLIED -> ResponseEntity.noContent().cacheControl(CacheControl.noStore()).build();
                case REJECTED -> error(400, "bad_request", "Gateway rejected the limits update");
                case UNCONFIRMED -> error(503, "busy", "Gateway has not confirmed the settings update");
            };
        } catch (ControlPatch.InvalidPatch ignored) {
            return error(400, "bad_request", "Invalid settings patch");
        } catch (DataAccessException | TransactionException error) {
            return error(503, "busy", "Settings storage unavailable");
        }
    }

    private static ResponseEntity<?> error(int code, String error, String message) {
        return ResponseEntity.status(code).cacheControl(CacheControl.noStore()).body(Map.of("error", error, "message", message));
    }
}
