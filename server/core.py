import hashlib
import json
import os
import secrets
import time
from collections import OrderedDict, deque
from pathlib import Path
from threading import Lock

from argon2 import PasswordHasher
from argon2.exceptions import VerificationError
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, Field
from sqlalchemy import create_engine, event, text
from sqlalchemy.engine import URL
from sqlalchemy.orm import sessionmaker

ROOT = Path(__file__).resolve().parent.parent
DATA = Path(os.getenv("DATA_DIR", ROOT / ".local/data")).resolve()
DATABASE = os.getenv("DATABASE_URL") or URL.create(
    "postgresql+psycopg",
    database=os.getenv("QMS_DB", "quality"),
    query={"host": str(ROOT / ".local/run"), "port": "55486"},
)
POOL_SIZE, MAX_OVERFLOW = 12, 14
engine = create_engine(
    DATABASE,
    pool_pre_ping=True,
    pool_size=POOL_SIZE,
    max_overflow=MAX_OVERFLOW,
    connect_args={"options": "-c timezone=Asia/Shanghai"},
)
Session = sessionmaker(engine, expire_on_commit=False)
hasher = PasswordHasher()
router = APIRouter()


@event.listens_for(Session, "after_rollback")
def discard_uncommitted_originals(db):
    # Only keys allocated by this transaction are eligible for removal.
    for path in db.info.pop("new_originals", []):
        path.unlink(missing_ok=True)


@event.listens_for(Session, "after_commit")
def clear_originals(db):
    db.info.pop("new_originals", None)


async def request_slot(request: Request):
    # Queue without occupying a worker thread. Otherwise a burst of logins or
    # lookups can leave every worker waiting for a connection held by a request
    # that still needs a worker to finish. Release only after session cleanup.
    async with request.state.db_slots:
        yield


def get_db(_slot=Depends(request_slot)):
    with Session.begin() as db:
        yield db


def finish_writes(request: Request, db=Depends(get_db)):
    # FastAPI's request-scoped session stays open until the last response byte
    # (needed by streaming exports). A mutation must commit BEFORE HTTP success,
    # so an immediate list refresh cannot observe a stale pre-commit snapshot.
    yield
    if request.method in {"POST", "PUT", "PATCH", "DELETE"}:
        db.commit()


def execute(db, sql, **params):
    return db.execute(text(sql), params)


def one(db, sql, **params):
    r = execute(db, sql, **params).mappings().first()
    return dict(r) if r is not None else None


def rows(db, sql, **params):
    return [dict(r) for r in execute(db, sql, **params).mappings()]


def audit(db, user, action, target, before=None, after=None):
    execute(
        db,
        """INSERT INTO audit_log(user_id,action,target,before_data,after_data)
     VALUES(:uid,:a,:t,cast(:b as jsonb),cast(:c as jsonb))""",
        uid=user["id"],
        a=action,
        t=str(target),
        b=json.dumps(before, default=str, ensure_ascii=False),
        c=json.dumps(after, default=str, ensure_ascii=False),
    )


def require(user, *roles):
    if user["role"] not in ("admin", *roles):
        raise HTTPException(403, "当前角色没有此项操作权限")


def check_scope(user, work_order):
    if user["scope"] and user["scope"] != work_order:
        raise HTTPException(403, "超出授权工单范围")


def get_object(db, user, code):
    code = str(code or "").strip()
    obj = one(db, "SELECT * FROM objects WHERE code=:c OR (serial_no<>'' AND serial_no=:c)", c=code)
    if not obj:
        raise HTTPException(404, "对象编号不存在，请先在基础资料建档")
    check_scope(user, obj["work_order"])
    return obj


def digest(token):
    return hashlib.sha256(token.encode()).hexdigest()


def session_user(request: Request, db=Depends(get_db)):
    user = one(
        db,
        """SELECT u.id,u.name,u.username,u.role,u.scope,u.must_change FROM sessions s JOIN users u ON u.id=s.user_id
      WHERE s.token=:t AND expires>now() AND u.active""",
        t=digest(request.cookies.get("qms", "")),
    )
    if not user:
        raise HTTPException(401, "登录已失效，请重新登录")
    return user


def current_user(user=Depends(session_user)):
    if user["must_change"]:
        raise HTTPException(403, "请先修改临时密码并重新登录")
    return user


def public_user(db, user):
    return {**user, "demo": bool(one(db, "SELECT 1 FROM settings WHERE key='demo'"))}


class Login(BaseModel):
    username: str = Field(max_length=80)
    password: str = Field(max_length=256)


class PasswordChange(BaseModel):
    current_password: str = Field(min_length=1, max_length=256)
    new_password: str = Field(min_length=10, max_length=256)


attempts = OrderedDict()
attempt_lock = Lock()


def check_password(db_hash, supplied, request, username, *, login=False):
    key = (request.client.host, username, login)
    with attempt_lock:
        now = time.monotonic()
        queue = attempts.setdefault(key, deque())
        attempts.move_to_end(key)
        if len(attempts) > 4096:
            attempts.popitem(last=False)
        while queue and queue[0] < now - 300:
            queue.popleft()
        if len(queue) >= 10:
            raise HTTPException(429, "验证过于频繁，请稍后再试")
        queue.append(now)
    try:
        correct = db_hash and hasher.verify(db_hash, supplied)
    except VerificationError:
        correct = False
    if not correct:
        if login:
            raise HTTPException(401, "账号或密码错误")
        raise HTTPException(422, "当前密码不正确")
    with attempt_lock:
        attempts.pop(key, None)


@router.post("/login")
def login(body: Login, request: Request, response: Response, db=Depends(get_db)):
    user = one(
        db,
        """SELECT id,name,username,role,scope,password_hash,must_change FROM users
           WHERE username=:u AND active FOR UPDATE""",
        u=body.username,
    )
    check_password(user and user.pop("password_hash"), body.password, request, body.username, login=True)
    token = secrets.token_urlsafe(40)
    execute(db, "UPDATE users SET last_login_at=clock_timestamp() WHERE id=:i", i=user["id"])
    execute(db, "DELETE FROM sessions WHERE expires<now()")
    execute(
        db, "INSERT INTO sessions VALUES (:t,:u,now()+interval '12 hours')", t=digest(token), u=user["id"]
    )
    response.set_cookie(
        "qms",
        token,
        httponly=True,
        secure=os.getenv("COOKIE_SECURE") == "1",
        samesite="strict",
        max_age=43200,
    )
    audit(db, user, "登录", user["username"])
    return public_user(db, user)


@router.get("/me")
def me(db=Depends(get_db), user=Depends(session_user)):
    return public_user(db, user)


def lock_account(db, user, request):
    row = one(db, "SELECT password_hash FROM users WHERE id=:i AND active FOR UPDATE", i=user["id"])
    if not row or not one(
        db,
        """SELECT 1 FROM sessions WHERE user_id=:i AND token=:t AND expires>now()""",
        i=user["id"],
        t=digest(request.cookies.get("qms", "")),
    ):
        raise HTTPException(401, "登录已失效，请重新登录")
    return row


@router.get("/account")
def account(request: Request, db=Depends(get_db), user=Depends(current_user)):
    return one(
        db,
        """SELECT count(*) session_count,max(expires) FILTER (WHERE token=:t) expires
                      FROM sessions WHERE user_id=:i AND expires>now()""",
        i=user["id"],
        t=digest(request.cookies["qms"]),
    )


@router.post("/account/logout-others")
def logout_others(request: Request, db=Depends(get_db), user=Depends(current_user)):
    lock_account(db, user, request)
    count = execute(
        db,
        "DELETE FROM sessions WHERE user_id=:i AND token<>:t AND expires>now()",
        i=user["id"],
        t=digest(request.cookies["qms"]),
    ).rowcount
    audit(db, user, "退出其他会话", user["username"], after={"撤销会话数": count})
    return {"revoked": count}


@router.post("/account/password")
def change_password(
    body: PasswordChange,
    request: Request,
    response: Response,
    db=Depends(get_db),
    user=Depends(session_user),
):
    row = lock_account(db, user, request)
    check_password(row["password_hash"], body.current_password, request, user["username"])
    if not body.new_password.strip() or body.current_password == body.new_password:
        raise HTTPException(422, "新密码不能全为空格或与当前密码相同")
    execute(
        db,
        """UPDATE users SET password_hash=:p,must_change=false,account_version=account_version+1
                   WHERE id=:i""",
        p=hasher.hash(body.new_password),
        i=user["id"],
    )
    count = execute(db, "DELETE FROM sessions WHERE user_id=:i", i=user["id"]).rowcount
    audit(db, user, "修改本人密码", user["username"], after={"撤销会话数": count})
    response.delete_cookie("qms")
    return {"ok": True}


@router.post("/logout")
def logout(request: Request, response: Response, db=Depends(get_db)):
    execute(db, "DELETE FROM sessions WHERE token=:t", t=digest(request.cookies.get("qms", "")))
    response.delete_cookie("qms")
    return {"ok": True}


@router.get("/health")
def health(db=Depends(get_db)):
    row = one(db, "SELECT 'ok' AS status,version_num AS revision FROM alembic_version")
    if not row:
        raise HTTPException(503, "数据库尚未初始化")
    return {**row, "test": engine.url.database.startswith("quality_test")}
