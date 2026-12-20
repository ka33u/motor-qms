"""Stable time pagination and exact unfiltered totals for inspection lists."""

from alembic import op

revision = "008"
down_revision = "007"


def upgrade():
    # The initial counts and trigger installation must see the same set of rows.
    op.get_bind().exec_driver_sql(
        """
        LOCK TABLE inspections, readings IN SHARE ROW EXCLUSIVE MODE;
        CREATE INDEX inspections_time_page ON inspections(inspected_at DESC,id DESC);
        CREATE INDEX inspections_recent ON inspections(updated_at DESC,id DESC);
        CREATE TABLE list_totals (
            bucket integer PRIMARY KEY,
            inspections bigint NOT NULL DEFAULT 0,
            readings bigint NOT NULL DEFAULT 0
        ) WITH (fillfactor=70);
        INSERT INTO list_totals
        SELECT -1,(SELECT count(*) FROM inspections),(SELECT count(*) FROM readings);

        -- A transaction always writes one bucket, even during a multi-sheet CSV import.
        -- Rows are signed deltas: a later transaction can remove older readings.
        CREATE FUNCTION track_list_total() RETURNS trigger LANGUAGE plpgsql AS $$
        DECLARE
            delta bigint;
        BEGIN
            IF TG_OP = 'TRUNCATE' THEN
                IF TG_TABLE_NAME = 'readings' THEN
                    UPDATE list_totals SET readings=0;
                ELSE
                    UPDATE list_totals SET inspections=0;
                END IF;
                RETURN NULL;
            END IF;
            SELECT count(*) INTO delta FROM changed_rows;
            IF delta=0 THEN RETURN NULL; END IF;
            IF TG_OP='DELETE' THEN delta := -delta; END IF;
            INSERT INTO list_totals(bucket,inspections,readings)
            VALUES (mod(pg_backend_pid(),4096),
                    CASE WHEN TG_TABLE_NAME='inspections' THEN delta ELSE 0 END,
                    CASE WHEN TG_TABLE_NAME='readings' THEN delta ELSE 0 END)
            ON CONFLICT (bucket) DO UPDATE
            SET inspections=list_totals.inspections+excluded.inspections,
                readings=list_totals.readings+excluded.readings;
            RETURN NULL;
        END $$;
        """
    )
    for table in ("inspections", "readings"):
        for action, ref in (("INSERT", "NEW"), ("DELETE", "OLD"), ("TRUNCATE", None)):
            transition = f"REFERENCING {ref} TABLE AS changed_rows" if ref else ""
            op.execute(
                f"CREATE TRIGGER total_{action} AFTER {action} ON {table} {transition} "
                "FOR EACH STATEMENT EXECUTE FUNCTION track_list_total()"
            )
