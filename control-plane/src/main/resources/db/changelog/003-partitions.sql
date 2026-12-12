--liquibase formatted sql

--changeset iqra:003-partition-helper splitStatements:false dbms:postgresql
CREATE FUNCTION iqra.ensure_reader_usage_daily_partition(for_day date)
RETURNS void
LANGUAGE plpgsql
STRICT
SET search_path = pg_catalog
AS $partition$
DECLARE
    month_start date := date_trunc('month', for_day::timestamp)::date;
    next_month date := (month_start + interval '1 month')::date;
    partition_name text := 'reader_usage_daily_' || to_char(month_start, 'YYYY_MM');
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended('iqra.' || partition_name, 0));
    EXECUTE format(
        'CREATE TABLE IF NOT EXISTS iqra.%I PARTITION OF iqra.reader_usage_daily FOR VALUES FROM (%L) TO (%L)',
        partition_name, month_start, next_month
    );
END
$partition$;
--rollback DROP FUNCTION iqra.ensure_reader_usage_daily_partition(date);

--changeset iqra:003-bootstrap-partitions dbms:postgresql
REVOKE ALL ON FUNCTION iqra.ensure_reader_usage_daily_partition(date) FROM PUBLIC;
-- Create coverage for the 90-day window plus next month, in UTC.
SELECT iqra.ensure_reader_usage_daily_partition(
    (date_trunc('month', CURRENT_TIMESTAMP AT TIME ZONE 'UTC') + months * interval '1 month')::date
)
FROM generate_series(-3, 1) AS offsets(months);
--rollback not required
