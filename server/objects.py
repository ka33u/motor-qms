from fastapi import APIRouter, Depends, Query

from .core import current_user, get_db, get_object, one, rows
from .incidents import stats
from .inspection import list_inspections

router = APIRouter()
DB, USER = Depends(get_db), Depends(current_user)


def visible(obj, user):
    if user["role"] not in ("service", "admin", "supervisor"):
        return {**obj, "customer": "", "shipped_at": None}
    return obj


@router.get("/objects")
def objects(
    q: str = "",
    kind: str = "",
    page: int = Query(1, ge=1),
    size: int = Query(20, ge=1, le=200),
    sort: str = "id",
    order: str = "desc",
    db=DB,
    user=USER,
):
    args = dict(k=kind, s=user["scope"], q="%" + q.strip() + "%")
    where = """ FROM objects WHERE (:k='' OR kind=:k) AND (:s='' OR work_order=:s)"""
    if q.strip():
        where += """ AND concat_ws(' ',code,serial_no,work_order,drawing,supplier,supplier_batch,material,model) ILIKE :q"""
    col = sort if sort in ("kind", "code", "work_order", "model", "id", "created_at") else "id"
    direction = "DESC" if order == "desc" else "ASC"
    data = rows(
        db,
        "SELECT *" + where + f" ORDER BY {col} {direction},id LIMIT :n OFFSET :off",
        **args,
        n=size,
        off=(page - 1) * size,
    )
    return dict(
        total=one(db, "SELECT count(*) n" + where, **args)["n"], items=[visible(r, user) for r in data]
    )


@router.get("/objects/by-code")
def lookup(code: str, db=DB, user=USER):
    return visible(get_object(db, user, code), user)


@router.get("/home")
def home(db=DB, user=USER):
    if user["scope"]:
        query = """SELECT
          count(*) filter(where status in ('草稿','已退回') and inspector_id=:uid) drafts,
          count(*) filter(where status='待复核') pending,
          count(*) filter(where result='不合格' and status<>'已作废') failed,
          count(*) filter(where status='仅归档') archived FROM inspections i JOIN objects o ON o.id=i.object_id
          WHERE work_order=:s"""
    else:
        # Separate index scans over the four queues avoid reading historical snapshots.
        query = """SELECT
          (SELECT count(*) FROM inspections WHERE status IN ('草稿','已退回') AND inspector_id=:uid) drafts,
          (SELECT count(*) FROM inspections WHERE status='待复核') pending,
          (SELECT count(*) FROM inspections WHERE result='不合格' AND status<>'已作废') failed,
          (SELECT count(*) FROM inspections WHERE status='仅归档') archived"""
    counts = one(db, query, s=user["scope"], uid=user["id"])
    return dict(
        counts=list(counts.values()),
        incidents=stats(db, user),
        recent=list_inspections(db, user, {"size": 8, "sort": "updated_at"})["items"],
    )
