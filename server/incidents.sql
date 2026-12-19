-- A shop-floor report can precede an inspection or even an object number.
CREATE SEQUENCE incident_number_seq;
CREATE TABLE incidents (
    id SERIAL PRIMARY KEY,
    no TEXT NOT NULL UNIQUE DEFAULT ('YC-' || to_char(current_date,'YYYYMMDD') || '-' || nextval('incident_number_seq')::text),
    title TEXT NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 100),
    description TEXT NOT NULL CHECK (length(btrim(description)) BETWEEN 1 AND 3000),
    category TEXT NOT NULL CHECK (category IN ('来料','加工','装配','试验','设备','工艺','其他')),
    severity TEXT NOT NULL CHECK (severity IN ('一般','严重','紧急')),
    occurred_at TIMESTAMPTZ NOT NULL,
    location TEXT NOT NULL DEFAULT '',
    quantity INTEGER CHECK (quantity >= 0),
    containment TEXT NOT NULL DEFAULT '',
    work_order TEXT NOT NULL DEFAULT '',
    object_id INTEGER REFERENCES objects(id),
    inspection_id INTEGER REFERENCES inspections(id),
    reporter_id INTEGER NOT NULL REFERENCES users(id),
    assignee_id INTEGER REFERENCES users(id),
    status TEXT NOT NULL DEFAULT '待处理' CHECK (status IN ('待处理','处理中','待复核','已关闭','已作废')),
    resolution TEXT NOT NULL DEFAULT '',
    version INTEGER NOT NULL DEFAULT 1 CHECK (version>0),
    client_request_id UUID,
    request_sha256 TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    closed_at TIMESTAMPTZ,
    CHECK (inspection_id IS NULL OR object_id IS NOT NULL),
    CHECK (status NOT IN ('处理中','待复核','已关闭') OR assignee_id IS NOT NULL),
    CHECK (status NOT IN ('待复核','已关闭') OR btrim(resolution)<>''),
    CHECK ((status IN ('已关闭','已作废')) = (closed_at IS NOT NULL)),
    UNIQUE (reporter_id,client_request_id)
);
CREATE INDEX incidents_date ON incidents(occurred_at DESC,id DESC);
CREATE INDEX incidents_scope ON incidents(work_order,occurred_at DESC,id DESC);
CREATE INDEX incidents_status ON incidents(status,occurred_at DESC,id DESC);
CREATE INDEX incidents_assigned ON incidents(assignee_id,status,occurred_at DESC);
CREATE INDEX incidents_inspection ON incidents(inspection_id,occurred_at DESC) WHERE inspection_id IS NOT NULL;
CREATE INDEX incidents_object ON incidents(object_id,occurred_at DESC) WHERE object_id IS NOT NULL;

CREATE TABLE incident_files (
    incident_id INTEGER NOT NULL REFERENCES incidents(id),
    file_id INTEGER NOT NULL UNIQUE REFERENCES files(id),
    PRIMARY KEY(incident_id,file_id)
);
CREATE TABLE incident_events (
    id BIGSERIAL PRIMARY KEY,
    incident_id INTEGER NOT NULL REFERENCES incidents(id),
    version INTEGER NOT NULL,
    actor_id INTEGER NOT NULL REFERENCES users(id),
    action TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    from_status TEXT NOT NULL,
    to_status TEXT NOT NULL,
    assignee_id INTEGER REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    UNIQUE(incident_id,version)
);
