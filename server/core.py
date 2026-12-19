import hashlib
import json
import os
import secrets
import time
from collections import defaultdict, deque
from pathlib import Path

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
engine = create_engine(
    DATABASE,
    pool_pre_ping=True,
    pool_size=12,
    max_overflow=14,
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


def get_db():
    with Session.begin() as db:
        yield db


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


def current_user(request: Request, db=Depends(get_db)):
    user = one(
        db,
        """SELECT u.id,u.name,u.username,u.role,u.scope FROM sessions s JOIN users u ON u.id=s.user_id
      WHERE s.token=:t AND expires>now() AND u.active""",
        t=digest(request.cookies.get("qms", "")),
    )
    if not user:
        raise HTTPException(401, "登录已失效，请重新登录")
    return user


def public_user(db, user):
    return {**user, "demo": bool(one(db, "SELECT 1 FROM settings WHERE key='demo'"))}


class Login(BaseModel):
    username: str = Field(max_length=80)
    password: str = Field(max_length=256)


attempts = defaultdict(deque)


@router.post("/login")
def login(body: Login, request: Request, response: Response, db=Depends(get_db)):
    queue = attempts[(request.client.host, body.username)]
    while queue and queue[0] < time.time() - 300:
        queue.popleft()
    if len(queue) >= 10:
        raise HTTPException(429, "登录过于频繁，稍后再试")
    queue.append(time.time())
    user = one(
        db,
        "SELECT id,name,username,role,scope,password_hash FROM users WHERE username=:u AND active",
        u=body.username,
    )
    try:
        if not user or not hasher.verify(user.pop("password_hash"), body.password):
            raise HTTPException(401, "账号或密码错误")
    except VerificationError:
        raise HTTPException(401, "账号或密码错误")
    queue.clear()
    token = secrets.token_urlsafe(40)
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
def me(db=Depends(get_db), user=Depends(current_user)):
    return public_user(db, user)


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
