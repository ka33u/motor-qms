-- A template family can have several drafts. The latest *applicable*
-- published version supersedes older versions within the same family.
CREATE TABLE templates (
    id SERIAL PRIMARY KEY,
    family UUID NOT NULL DEFAULT gen_random_uuid(),
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    material TEXT NOT NULL DEFAULT '',
    drawing TEXT NOT NULL DEFAULT '',
    revision TEXT NOT NULL DEFAULT '',
    process TEXT NOT NULL DEFAULT '',
    effective DATE NOT NULL DEFAULT CURRENT_DATE,
    items JSONB NOT NULL CHECK (jsonb_typeof(items)='array'),
    status TEXT NOT NULL DEFAULT '草稿' CHECK (status IN ('草稿','已发布','已停用')),
    created_by INTEGER REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE(family,version)
);
CREATE INDEX templates_match ON templates(kind,effective) WHERE status='已发布';

CREATE SEQUENCE inspection_number_seq;
CREATE TABLE inspections (
    id SERIAL PRIMARY KEY,
    no TEXT UNIQUE NOT NULL DEFAULT ('JY-' || to_char(current_date,'YYYYMMDD') || '-' || nextval('inspection_number_seq')::text),
    object_id INTEGER NOT NULL REFERENCES objects(id),
    template_id INTEGER REFERENCES templates(id),
    snapshot JSONB NOT NULL DEFAULT '{}',
    template_name TEXT NOT NULL,
    drawing TEXT NOT NULL DEFAULT '',
    revision TEXT NOT NULL DEFAULT '',
    process TEXT NOT NULL DEFAULT '',
    device TEXT NOT NULL DEFAULT '',
    details JSONB NOT NULL DEFAULT '{}',
    inspected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    inspector_id INTEGER NOT NULL REFERENCES users(id),
    submitted_by INTEGER REFERENCES users(id),
    submitted_at TIMESTAMPTZ,
    reviewer_id INTEGER REFERENCES users(id),
    reviewed_at TIMESTAMPTZ,
    parent_id INTEGER REFERENCES inspections(id),
    root_id INTEGER REFERENCES inspections(id),
    reason TEXT NOT NULL DEFAULT '',
    review_reason TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT '草稿' CHECK (status IN ('草稿','待复核','已审核','已退回','已作废','仅归档')),
    result TEXT NOT NULL DEFAULT '待判定' CHECK (result IN ('合格','不合格','待判定','待补录')),
    release TEXT NOT NULL DEFAULT '未放行' CHECK (release IN ('未放行','已放行','拒收')),
    issues JSONB NOT NULL DEFAULT '[]',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (status <> '仅归档' OR result = '待补录'),
    CHECK (release <> '已放行' OR (result = '合格' AND status = '已审核')),
    CHECK ((root_id IS NULL)=(parent_id IS NULL))
);
CREATE INDEX inspections_object ON inspections(object_id,inspected_at DESC);
CREATE INDEX inspections_family ON inspections(root_id) WHERE root_id IS NOT NULL;
CREATE INDEX inspections_filter ON inspections(drawing,revision,process,inspected_at DESC);
CREATE INDEX inspections_time ON inspections(inspected_at DESC);
CREATE INDEX inspections_queue ON inspections(status,inspector_id,id DESC);
CREATE INDEX inspections_exception ON inspections(id DESC) WHERE result='不合格' AND status<>'已作废';
CREATE INDEX inspections_device ON inspections(device,inspected_at DESC);

CREATE TABLE inspection_items (
    inspection_id INTEGER NOT NULL REFERENCES inspections(id),
    item_code TEXT NOT NULL,
    item_name TEXT NOT NULL,
    criteria JSONB NOT NULL,
    PRIMARY KEY(inspection_id,item_code)
);
CREATE INDEX inspection_items_name ON inspection_items(item_name,inspection_id);

CREATE TABLE readings (
    id BIGSERIAL PRIMARY KEY,
    inspection_id INTEGER NOT NULL,
    item_code TEXT NOT NULL,
    sample TEXT NOT NULL DEFAULT '',
    point TEXT NOT NULL DEFAULT '',
    condition TEXT NOT NULL DEFAULT '',
    raw TEXT,
    unit TEXT NOT NULL DEFAULT '',
    value NUMERIC,
    converted NUMERIC,
    basis TEXT NOT NULL DEFAULT '',
    instrument TEXT NOT NULL DEFAULT '',
    measured_by INTEGER NOT NULL REFERENCES users(id),
    measured_at TIMESTAMPTZ NOT NULL,
    result TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    FOREIGN KEY(inspection_id,item_code) REFERENCES inspection_items(inspection_id,item_code)
);
CREATE INDEX readings_sheet ON readings(inspection_id,id);
CREATE INDEX readings_item_range ON readings(item_code,value,inspection_id);
CREATE INDEX readings_item_time ON readings(item_code,measured_at DESC);
CREATE INDEX readings_instrument ON readings(instrument,measured_at DESC) WHERE instrument<>'';
