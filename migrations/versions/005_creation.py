"""Bind retried manual inspection requests to their original inspection."""

from alembic import op

revision = "005"
down_revision = "004"


def upgrade():
    op.execute("""
        CREATE TABLE inspection_creation (
            inspector_id INTEGER NOT NULL REFERENCES users(id),
            client_request_id UUID NOT NULL,
            request_sha256 TEXT NOT NULL CHECK (request_sha256 ~ '^[0-9a-f]{64}$'),
            inspection_id INTEGER NOT NULL UNIQUE REFERENCES inspections(id),
            created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            PRIMARY KEY (inspector_id, client_request_id)
        )
    """)
