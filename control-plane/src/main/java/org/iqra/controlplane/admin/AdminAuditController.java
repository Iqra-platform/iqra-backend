package org.iqra.controlplane.admin;

import jakarta.servlet.http.HttpServletRequest;
import java.sql.Timestamp;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;
import java.util.List;
import java.util.UUID;
import org.springframework.context.annotation.Profile;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;

@RestController
@Profile("service")
class AdminAuditController {
    private final JdbcTemplate db;
    AdminAuditController(JdbcTemplate db) { this.db=db; }
    record Entry(UUID id,Instant at,String actor,String action,String targetType,String targetId,String reason) {}
    record Page(List<Entry> items,Long total) {}
    @Transactional(readOnly=true)
    @GetMapping("/admin/audit")
    ResponseEntity<Page> list(HttpServletRequest request,@RequestParam(required=false) String action,
            @RequestParam(required=false) String targetId,@RequestParam(required=false) LocalDate from,
            @RequestParam(required=false) LocalDate through,@RequestParam(defaultValue="1") int page,
            @RequestParam(defaultValue="10") int limit,@RequestParam(defaultValue="false") boolean includeTotal) {
        if (!"owner".equals(request.getAttribute("iqra.admin.role"))) throw new ResponseStatusException(HttpStatus.FORBIDDEN);
        var window=new AdminPageWindow(page,includeTotal,null,limit);
        if ((from==null)!=(through==null)||from!=null&&through.isBefore(from)||action!=null&&!action.matches("[a-zA-Z0-9_.-]{1,100}")||targetId!=null&&targetId.length()>256)
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        db.execute("SET LOCAL statement_timeout = '5s'");
        var zone=ZoneId.of("Africa/Cairo");
        Timestamp start=from==null?null:Timestamp.from(from.atStartOfDay(zone).toInstant());
        Timestamp end=through==null?null:Timestamp.from(through.plusDays(1).atStartOfDay(zone).toInstant());
        String filter="""
            FROM iqra.audit_log WHERE (?::text IS NULL OR action=?) AND (?::text IS NULL OR target_id=?)
              AND (?::timestamptz IS NULL OR at>=?::timestamptz) AND (?::timestamptz IS NULL OR at<?::timestamptz)
            """;
        var args=new java.util.ArrayList<Object>(java.util.Arrays.asList(action,action,targetId,targetId,start,start,end,end));
        Long total=includeTotal?db.queryForObject("SELECT count(*) "+filter,Long.class,args.toArray()):null;
        args.add(limit);args.add(window.offset());
        var rows=db.query("SELECT id,at,actor,action,target_type,target_id,reason "+filter+" ORDER BY at DESC,id DESC LIMIT ? OFFSET ?",
            (row,index)->new Entry(row.getObject(1,UUID.class),row.getTimestamp(2).toInstant(),row.getString(3),row.getString(4),row.getString(5),row.getString(6),row.getString(7)),args.toArray());
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(new Page(rows,total));
    }
}

