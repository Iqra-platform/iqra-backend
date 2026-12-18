package org.iqra.controlplane.admin;

import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;

/** Optional numbered navigation preserves the existing cursor API for callers. */
record AdminPageWindow(Integer page, boolean includeTotal, UUID cursor, int limit) {
    AdminPageWindow {
        if (limit < 1 || limit > 50 || page != null && (page < 1 || cursor != null)
                || includeTotal && cursor != null) throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
    }
    long offset() {
        return page == null ? 0 : ((long) page - 1) * limit;
    }
}
