CREATE TABLE imports (
    id serial PRIMARY KEY,
    batch_no text UNIQUE NOT NULL,
    file_id int NOT NULL REFERENCES files(id),
    created_by int NOT NULL REFERENCES users(id),
    created_at timestamptz NOT NULL DEFAULT now(),
    parser_version text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('检验导入','历史归档')),
    archive_key text UNIQUE
);
CREATE TABLE import_rows (
    import_id int NOT NULL REFERENCES imports(id),
    row_no int NOT NULL CHECK (row_no > 0),
    inspection_id int NOT NULL REFERENCES inspections(id),
    source text NOT NULL,
    device_run text NOT NULL,
    line_key text NOT NULL,
    digest text NOT NULL,
    duplicate boolean NOT NULL DEFAULT false,
    PRIMARY KEY (import_id,row_no)
);
-- A later file may include old rows alongside new ones. Retain all of its links
-- for file access checks, with one authoritative row per upstream identity.
CREATE UNIQUE INDEX import_identity ON import_rows (source,device_run,line_key)
    WHERE NOT duplicate AND device_run <> '';
CREATE INDEX import_inspection ON import_rows (inspection_id);
CREATE INDEX imports_time ON imports (created_at DESC);
