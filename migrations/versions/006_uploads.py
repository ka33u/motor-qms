"""Per-inspection retry identifiers for manual attachment uploads."""

from alembic import op

revision = "006"
down_revision = "005"


def upgrade():
    op.execute("ALTER TABLE file_links ADD COLUMN upload_request_id uuid")
    op.execute("""CREATE UNIQUE INDEX uq_inspection_upload_request
                  ON file_links(inspection_id,upload_request_id) WHERE upload_request_id IS NOT NULL""")
