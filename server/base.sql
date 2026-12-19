CREATE TABLE users (
 id serial PRIMARY KEY, username text UNIQUE NOT NULL, name text NOT NULL,
 role text NOT NULL CHECK(role IN ('admin','inspector','supervisor','assembler','engineer','service')),
 scope text NOT NULL DEFAULT '', active boolean NOT NULL DEFAULT true, password_hash text NOT NULL
);
CREATE TABLE sessions (
 token text PRIMARY KEY, user_id int NOT NULL REFERENCES users, expires timestamptz NOT NULL
);
CREATE INDEX ON sessions(user_id);
CREATE TABLE audit_log (
 id bigserial PRIMARY KEY, user_id int NOT NULL REFERENCES users, action text NOT NULL, target text NOT NULL,
 before_data jsonb, after_data jsonb, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON audit_log(target,created_at);
CREATE TABLE objects (
 id serial PRIMARY KEY, code text UNIQUE NOT NULL CHECK (btrim(code) <> ''), serial_no text NOT NULL DEFAULT '',
 kind text NOT NULL CHECK (btrim(kind) <> ''), model text NOT NULL DEFAULT '', work_order text NOT NULL DEFAULT '',
 material text NOT NULL DEFAULT '', drawing text NOT NULL DEFAULT '', revision text NOT NULL DEFAULT '',
 supplier text NOT NULL DEFAULT '', supplier_batch text NOT NULL DEFAULT '', receipt text NOT NULL DEFAULT '',
 brand text NOT NULL DEFAULT '', spec text NOT NULL DEFAULT '', customer text NOT NULL DEFAULT '', shipped_at timestamptz,
 is_batch boolean NOT NULL DEFAULT false, source text NOT NULL DEFAULT '本地建档', created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX ON objects(serial_no) WHERE serial_no <> '';
CREATE INDEX ON objects(work_order,kind);
CREATE INDEX ON objects(supplier_batch);
CREATE INDEX ON objects(drawing,revision);
CREATE INDEX ON objects(model);
CREATE INDEX ON objects(supplier);
CREATE TABLE catalog (
 id serial PRIMARY KEY, kind text NOT NULL, code text NOT NULL, name text NOT NULL, note text NOT NULL DEFAULT '',
 source text NOT NULL, UNIQUE(kind,code)
);
CREATE TABLE issues (
 work_order text NOT NULL CHECK(work_order<>''), part_id integer NOT NULL REFERENCES objects,
 issued_at timestamptz NOT NULL DEFAULT now(), source text NOT NULL, PRIMARY KEY(work_order,part_id)
);
CREATE INDEX ON issues(part_id);
CREATE TABLE assemblies (
 id serial PRIMARY KEY, motor_id int NOT NULL REFERENCES objects, part_id int NOT NULL REFERENCES objects,
 position text NOT NULL CHECK(btrim(position)<>''), installed_at timestamptz NOT NULL, removed_at timestamptz,
 installed_by int NOT NULL REFERENCES users, removed_by int REFERENCES users, note text NOT NULL DEFAULT '',
 removal_reason text NOT NULL DEFAULT '', CHECK(removed_at IS NULL OR removed_at > installed_at),
 CHECK(motor_id <> part_id)
);
CREATE UNIQUE INDEX ON assemblies(motor_id,position) WHERE removed_at IS NULL;
CREATE INDEX ON assemblies(part_id,installed_at,removed_at);
CREATE INDEX ON assemblies(motor_id,installed_at,removed_at);
CREATE TABLE files (
 id serial PRIMARY KEY, name text NOT NULL, storage_key text UNIQUE NOT NULL, size bigint NOT NULL,
 sha256 text NOT NULL, mime text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), created_by int NOT NULL REFERENCES users
);
CREATE TABLE exports (
 id serial PRIMARY KEY, created_by int NOT NULL REFERENCES users, scope text NOT NULL, state text NOT NULL DEFAULT '排队中',
 total int NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT now(), filters jsonb NOT NULL
);
CREATE TABLE settings(key text PRIMARY KEY,value text NOT NULL);
