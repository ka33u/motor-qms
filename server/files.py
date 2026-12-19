import hashlib
import io
import os
import uuid
import warnings
import zipfile
from pathlib import Path
from typing import Protocol

from fastapi import APIRouter, Depends, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse, Response
from PIL import Image

from .core import (
    DATA,
    audit,
    check_scope,
    current_user,
    execute,
    get_db,
    one,
    require,
    rows,
)

router = APIRouter()
LIMIT = int(os.getenv("MAX_UPLOAD_MB", "25")) * 1024 * 1024
PREVIEW = ("image/jpeg", "image/png", "image/webp", "application/pdf", "text/plain", "text/csv")


class BlobStore(Protocol):
    """S3 implementations can materialize a temporary local download for FileResponse."""

    def write(self, key: str, content: bytes): ...
    def path(self, key: str) -> Path: ...


class Volume:
    def path(self, key):
        return DATA / "files" / key[:2] / key

    def write(self, key, content):
        dest = self.path(key)
        dest.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with dest.open("xb") as out:
            try:
                out.write(content)
                out.flush()
            except OSError:
                dest.unlink(missing_ok=True)
                raise


storage: BlobStore = Volume()


def validate_file(name, content):
    if not content or len(content) > LIMIT:
        raise HTTPException(422, f"文件为空或超过 {LIMIT // 1048576} MB")
    if not name or any(c in name for c in ("/", "\\", "\r", "\n", "\x00")) or len(name) > 220:
        raise HTTPException(422, "原文件名无效")
    ext = Path(name).suffix.lower()
    try:
        images = {".jpg": "JPEG", ".jpeg": "JPEG", ".png": "PNG", ".webp": "WEBP"}
        if ext in images:
            with warnings.catch_warnings():
                warnings.simplefilter("error", Image.DecompressionBombWarning)
                with Image.open(io.BytesIO(content)) as im:
                    if im.format == images[ext] and im.width * im.height <= 40000000:
                        im.verify()
                        return Image.MIME[images[ext]]
        elif ext == ".pdf" and content.startswith(b"%PDF-") and b"%%EOF" in content[-4096:]:
            return "application/pdf"
        elif ext == ".xlsx":
            with zipfile.ZipFile(io.BytesIO(content)) as z:
                if (
                    len(z.infolist()) < 3000
                    and sum(i.file_size for i in z.infolist()) <= 100 * 1024 * 1024
                    and {"xl/workbook.xml", "[Content_Types].xml"}.issubset(z.namelist())
                    and not any(x.lower().endswith("vbaproject.bin") for x in z.namelist())
                ):
                    return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        elif ext in (".csv", ".txt") or ext in os.getenv("TRIAL_TEXT_EXTENSIONS", ".dat").split(","):
            if b"\x00" not in content and not content.startswith((b"MZ", b"PK\x03\x04", b"%PDF")):
                try:
                    content.decode("utf-8-sig")
                except UnicodeError:
                    content.decode("gb18030")
                return "text/csv" if ext == ".csv" else "text/plain"
    except Exception as exc:
        raise HTTPException(422, "无法读取附件，请核对文件格式") from exc
    raise HTTPException(422, "不支持的文件格式或扩展名与实际内容不一致")


def store_file(db, user, name, content):
    mime = validate_file(name, content)
    key = uuid.uuid4().hex
    storage.write(key, content)
    db.info.setdefault("new_originals", []).append(storage.path(key))
    f = one(
        db,
        """INSERT INTO files(name,storage_key,size,sha256,mime,created_by)
       VALUES(:n,:k,:s,:h,:m,:u) RETURNING id""",
        n=name,
        k=key,
        s=len(content),
        h=hashlib.sha256(content).hexdigest(),
        m=mime,
        u=user["id"],
    )
    audit(db, user, "上传原件", f["id"], after=name)
    return f["id"]


def link_file(db, file_id, inspection_id, request_id=None):
    execute(
        db,
        """INSERT INTO file_links(file_id,inspection_id,upload_request_id)
                   VALUES(:f,:i,:r) ON CONFLICT (file_id,inspection_id) DO NOTHING""",
        f=file_id,
        i=inspection_id,
        r=request_id,
    )


def guard(db, user, i, lock=False):
    record = one(
        db,
        """SELECT i.status,i.inspector_id,o.work_order FROM inspections i JOIN objects o ON o.id=i.object_id
      WHERE i.id=:i"""
        + (" FOR UPDATE OF i" if lock else ""),
        i=i,
    )
    if not record:
        raise HTTPException(404, "检验单不存在")
    check_scope(user, record["work_order"])
    return record


scope_sql = """ AND (:scope='' OR NOT EXISTS(SELECT 1 FROM file_links l2 JOIN inspections i2 ON i2.id=l2.inspection_id
    JOIN objects o2 ON o2.id=i2.object_id WHERE l2.file_id=f.id AND o2.work_order<>:scope))
    AND (:scope='' OR NOT EXISTS(SELECT 1 FROM incident_files x JOIN incidents d ON d.id=x.incident_id
    LEFT JOIN objects ob ON ob.id=d.object_id WHERE x.file_id=f.id AND
    (d.work_order<>:scope OR (d.object_id IS NOT NULL AND ob.work_order<>:scope))))"""


@router.get("/inspections/{i}/files")
def list_files(i: int, db=Depends(get_db), user=Depends(current_user)):
    guard(db, user, i)
    result = rows(
        db,
        """SELECT f.id,f.name,f.size,f.sha256,f.created_at,u.name uploader,f.mime FROM files f
    JOIN users u ON f.created_by=u.id JOIN file_links l ON l.file_id=f.id WHERE l.inspection_id=:i"""
        + scope_sql
        + " ORDER BY f.id",
        i=i,
        scope=user["scope"],
    )
    return [{**f, "previewable": f["mime"] in PREVIEW} for f in result]


@router.post("/inspections/{i}/files")
def upload(
    i: int,
    file: UploadFile,
    upload_request_id: uuid.UUID | None = Form(None),
    db=Depends(get_db),
    user=Depends(current_user),
):
    require(user, "inspector", "supervisor")
    doc = guard(db, user, i, True)
    if doc["status"] not in ("草稿", "已退回", "仅归档"):
        raise HTTPException(409, "已提交的单据禁止追加附件")
    if doc["inspector_id"] != user["id"]:
        require(user, "supervisor")
    content = file.file.read(LIMIT + 1)
    if upload_request_id is not None:
        prior = one(
            db,
            """SELECT f.id,f.created_by,f.name,f.sha256 FROM file_links l
                          JOIN files f ON l.file_id=f.id
                          WHERE l.inspection_id=:i AND l.upload_request_id=:r""",
            i=i,
            r=upload_request_id,
        )
        if prior:
            if (
                prior["created_by"] != user["id"]
                or prior["name"] != file.filename
                or hashlib.sha256(content).hexdigest() != prior["sha256"]
            ):
                raise HTTPException(409, "该上传请求已关联其他原件，请核对附件清单")
            return {"id": prior["id"], "replayed": True}
    fid = store_file(db, user, file.filename, content)
    link_file(db, fid, i, upload_request_id)
    return {"id": fid}


@router.get("/files/{fid}")
def download(
    fid: int, preview: bool = False, thumb: bool = False, db=Depends(get_db), user=Depends(current_user)
):
    f = one(
        db,
        """SELECT * FROM files f WHERE f.id=:i AND (EXISTS(SELECT 1 FROM file_links WHERE file_id=f.id)
         OR EXISTS(SELECT 1 FROM incident_files WHERE file_id=f.id))"""
        + scope_sql,
        i=fid,
        scope=user["scope"],
    )
    if not f:
        raise HTTPException(403, "文件不存在或未获完整数据授权")
    path = storage.path(f["storage_key"])
    if not path.is_file():
        raise HTTPException(410, "原件暂不可用，请联系管理员")
    audit(db, user, "预览原件" if preview or thumb else "下载原件", fid, after=f["name"])
    if thumb and f["mime"].startswith("image/"):
        with Image.open(path) as im:
            im.thumbnail((180, 140))
            out = io.BytesIO()
            im.convert("RGB").save(out, "JPEG")
            return Response(out.getvalue(), media_type="image/jpeg")
    inline = preview and f["mime"] in PREVIEW
    return FileResponse(
        path,
        filename=f["name"],
        media_type=f["mime"] if f["mime"] != "text/csv" or not inline else "text/plain",
        content_disposition_type="inline" if inline else "attachment",
        headers={
            "X-Checksum-SHA256": f["sha256"],
            "Content-Security-Policy": "default-src 'none'; sandbox",
        },
    )
