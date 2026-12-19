from pathlib import Path

from alembic import op

revision = "003"
down_revision = "002"


def upgrade():
    op.get_bind().exec_driver_sql(
        (Path(__file__).parents[2] / "server/imports.sql").read_text(),
        execution_options={"no_parameters": True},
    )
