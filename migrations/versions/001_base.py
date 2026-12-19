from pathlib import Path

from alembic import op

revision = "001"
down_revision = None


def upgrade():
    sql = (Path(__file__).parents[2] / "server" / "base.sql").read_text()
    op.get_bind().exec_driver_sql(sql, execution_options={"no_parameters": True})
