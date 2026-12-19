from urllib.parse import urlsplit

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from sqlalchemy.exc import DataError, IntegrityError

from . import admin, core, files, hd02, imports, inspection, master, objects, trace
from .core import ROOT
from .files import LIMIT

app = FastAPI(title="电机检验与质量追溯系统", version="1.0.0")


@app.middleware("http")
async def protect(request: Request, call_next):
    if request.headers.get("content-length", "").isdigit() and int(request.headers["content-length"]) > max(
        12 * 1024 * 1024, LIMIT + 1024 * 1024
    ):
        return JSONResponse({"detail": "上传内容超过服务器限制，请缩小文件后重试"}, 413)
    origin = request.headers.get("origin")
    if (
        request.method not in ("GET", "HEAD", "OPTIONS")
        and origin
        and urlsplit(origin).netloc != request.headers.get("host")
    ):
        return JSONResponse({"detail": "请从系统页面提交"}, 403)
    response = await call_next(request)
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "SAMEORIGIN"
    response.headers["Referrer-Policy"] = "same-origin"
    if request.url.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-store"
    return response


@app.exception_handler(IntegrityError)
async def conflict(req, exc):
    return JSONResponse({"detail": "编号重复、关联失效或位置冲突，请刷新后核对"}, 409)


@app.exception_handler(DataError)
async def invalid(req, exc):
    return JSONResponse({"detail": "字段格式或数值范围有误"}, 422)


for mod in [core, files, hd02, inspection, imports, objects, trace, master, admin]:
    app.include_router(mod.router, prefix="/api")

app.mount("/", StaticFiles(directory=ROOT / "dist", html=True, check_dir=False))
