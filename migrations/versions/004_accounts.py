"""Account lifecycle and scoped export history."""

from alembic import op

revision = "004"
down_revision = "003"


def upgrade():
    op.execute("""
        ALTER TABLE users
            ADD COLUMN must_change boolean NOT NULL DEFAULT false,
            ADD COLUMN account_version integer NOT NULL DEFAULT 1,
            ADD COLUMN last_login_at timestamptz
    """)
    op.execute("""
        UPDATE users u SET last_login_at=l.t FROM (
            SELECT user_id,max(created_at) t FROM audit_log WHERE action='登录' GROUP BY user_id
        ) l WHERE l.user_id=u.id
    """)
    op.execute("CREATE INDEX ix_exports_owner_scope ON exports(created_by,scope,id DESC)")
    op.execute("CREATE INDEX ix_sessions_expiry ON sessions(expires)")
