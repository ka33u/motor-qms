"""Daily quality incidents, evidence and immutable action history."""

from pathlib import Path

from alembic import op

revision = "007"
down_revision = "006"


def upgrade():
    op.get_bind().exec_driver_sql(
        (Path(__file__).parents[2] / "server/incidents.sql").read_text(),
        execution_options={"no_parameters": True},
    )
