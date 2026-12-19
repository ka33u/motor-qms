from pathlib import Path

from alembic import op

revision = "002"
down_revision = "001"


def upgrade():
    sql = (Path(__file__).parents[2] / "server/inspection.sql").read_text()
    op.get_bind().exec_driver_sql(sql, execution_options={"no_parameters": True})
    op.execute("""CREATE TABLE file_links(file_id int REFERENCES files, inspection_id int REFERENCES inspections,
        PRIMARY KEY(file_id,inspection_id))""")
    op.execute("CREATE INDEX ON file_links(inspection_id)")
