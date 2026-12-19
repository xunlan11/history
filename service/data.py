from __future__ import annotations

import asyncio
import json
import base64
import binascii
import hashlib
import mimetypes
import os
import re
import secrets
import shutil
import sqlite3
import sys
import threading
import time
from contextlib import asynccontextmanager, contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Literal
from urllib.parse import quote

from fastapi import FastAPI, File, Form, HTTPException, Query, UploadFile, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from starlette.concurrency import run_in_threadpool
from pydantic import BaseModel, Field

from service.extract import FileExtractionError, extract_file_content
from service import scheduler as processing_scheduler
from service import variant as variant_service
from service import reader_index, reader_content
from service import outline as outline_service
from service import retrieval, uploads
from service.embedding import EmbeddingClient, semantic_enabled, probe_embedding_health
from service.retrieval_types import RetrievalRequest, EvidenceValidationRequest
from service.retrieval_worker import SemanticWorker
from service.task_progress import read_progress, set_progress
from contextvars import ContextVar
from service.wenqu_sso import SsoResolver, verify_service_token


APP_DIR = Path(__file__).resolve().parent.parent
DB_PATH = Path(os.getenv("DATA_DB_PATH", APP_DIR / "storage" / "app.db")).resolve()
STORAGE_DIR = Path(os.getenv("DATA_STORAGE_DIR", DB_PATH.parent)).resolve()
FILE_STORAGE_DIR = Path(os.getenv("DATA_FILE_STORAGE_DIR", STORAGE_DIR / "files")).resolve()
PUBLIC_BASE_URL = os.getenv("DATA_PUBLIC_BASE_URL", "/history/api/data").rstrip("/")
SCHEMA_VERSION = 9
SESSIONS: dict[str, dict[str, Any]] = {}
DATA_URL_RE = re.compile(r"^data:(?P<mime>[-\w.+/]+)?;base64,(?P<data>.+)$", re.DOTALL)

FILE_STORAGE_DIR.mkdir(parents=True, exist_ok=True)

app = FastAPI(title="近代军史数智平台数据服务")
app.mount("/files", StaticFiles(directory=str(FILE_STORAGE_DIR)), name="files")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

# 站点认证模式：``sso`` = 走问渠统一登录（wenqu_session Cookie 跳转 /login）；
# ``local`` = 本站本地账号（登录弹窗 + Bearer Token）。两站共用同一份后端代码，
# 靠环境变量区分：literature 设 AUTH_MODE=sso，history 保持默认 local。
AUTH_MODE = os.getenv("AUTH_MODE", "local").strip().lower() or "local"
_sso = SsoResolver(os.getenv("DATABASE_URL", ""))
_current_user: ContextVar[dict[str, Any] | None] = ContextVar("current_user", default=None)


def _user_from_sso(request: Request) -> dict[str, Any] | None:
    token = request.cookies.get("wenqu_session")
    if not token:
        return None
    account = _sso.resolve_account(token)
    if not account:
        return None
    with database() as connection:
        local = get_or_create_local_account(connection, account)
    return {"id": local["id"], "username": local["username"], "isAdmin": bool(local["is_admin"]), "role": "admin" if local["is_admin"] else "user"}


def pages_index_requested(request: Request) -> bool:
    """请求带 X-Pages-Mode: index 时只返回页索引，否则返回整本页正文。"""
    return (request.headers.get("x-pages-mode") or "").strip().lower() == "index"


def _user_from_bearer(request: Request) -> dict[str, Any] | None:
    token = (request.headers.get("authorization") or "").removeprefix("Bearer ").strip()
    if not token:
        return None
    return SESSIONS.get(token)


@app.middleware("http")
async def auth_middleware(request: Request, call_next):
    user = _user_from_sso(request) if AUTH_MODE == "sso" else _user_from_bearer(request)
    _current_user.set(user)
    try:
        return await call_next(request)
    finally:
        _current_user.set(None)


class SyncPayload(BaseModel):
    """整库快照推送：只包含文献与对话；书架走 PUT /api/shelf。"""
    schemaVersion: int
    documents: list[dict[str, Any]] = Field(default_factory=list)
    conversations: list[dict[str, Any]] = Field(default_factory=list)
    deletedDocumentIds: list[str] = Field(default_factory=list)
    deletedConversationIds: list[str] = Field(default_factory=list)


class ShelfSavePayload(BaseModel):
    """书架单独保存：只带文件夹与排序，不含文献正文或对话。"""
    shelf: dict[str, Any]


class ConversationFileTextPayload(BaseModel):
    extractedText: str = ""
    status: str = "ready"
    warnings: list[str] = Field(default_factory=list)


class ConversationSharePayload(BaseModel):
    conversationId: str
    turnIds: list[str] = Field(default_factory=list)

class Credentials(BaseModel):
    username: str
    password: str

class UserCreate(BaseModel):
    username: str
    password: str
    isAdmin: bool = False

class UserAdminUpdate(BaseModel):
    isAdmin: bool = False


class RebindPayload(BaseModel):
    toId: str = ""


class PageAnnotationUpdate(BaseModel):
    content: str = Field(default="", max_length=100_000)


class PageTextPayload(BaseModel):
    text: str = Field(default="", max_length=500_000)


class ReadingProgressUpdate(BaseModel):
    pageId: str = Field(min_length=1, max_length=200)


class VariantConvertPayload(BaseModel):
    variant: str = "simplified"
    texts: list[str] = Field(default_factory=list, max_length=5000)


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def next_available_user_id(connection: sqlite3.Connection) -> int:
    """返回当前未分配的最小正整数用户 ID。"""
    rows = connection.execute("SELECT id FROM users ORDER BY id").fetchall()
    candidate = 1
    for row in rows:
        user_id = int(row["id"])
        if user_id < candidate:
            continue
        if user_id > candidate:
            break
        candidate += 1
    return candidate


def insert_user(connection: sqlite3.Connection, username: str, password: str, is_admin: bool) -> dict[str, Any]:
    connection.execute("BEGIN IMMEDIATE")
    user_id = next_available_user_id(connection)
    with connection:
        connection.execute(
            "INSERT INTO users(id,username,password_hash,is_admin,created_at) VALUES(?,?,?,?,?)",
            (user_id, username, hash_password(password), int(is_admin), now_iso()),
        )
    return {"id": user_id, "username": username, "isAdmin": bool(is_admin)}


def connect() -> sqlite3.Connection:
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(DB_PATH, timeout=30)
    connection.row_factory = sqlite3.Row
    try:
        _ensure_ready(connection, str(DB_PATH))
        connection.execute("PRAGMA foreign_keys=ON")
    except Exception:
        connection.close()
        raise
    return connection


@contextmanager
def database():
    connection = connect()
    try:
        yield connection
    finally:
        connection.close()


# 建表、WAL 与列齐全校验每进程对同一个库只做一次：WAL 记在库文件里，表结构运行期不变。
# 运行中替换库文件需重启服务。
_SCHEMA_LOCK = threading.Lock()
_SCHEMA_READY: set[str] = set()


def _ensure_ready(connection: sqlite3.Connection, key: str) -> None:
    if key in _SCHEMA_READY:
        return
    with _SCHEMA_LOCK:
        if key in _SCHEMA_READY:
            return
        connection.execute("PRAGMA journal_mode=WAL")
        ensure_schema(connection)
        _SCHEMA_READY.add(key)



_REQUIRED_SCHEMA_COLUMNS = {
    "app_meta": {"key", "value"},
    "documents": {"id", "payload", "sort_order", "updated_at", "deleted_at", "version", "owner_id", "visibility"},
    "users": {"id", "username", "password_hash", "is_admin", "created_at", "sso_account_id", "deleted_at"},
    "roles": {"account_id", "username", "role"},
    "document_pages": {"id", "document_id", "page_number", "payload", "updated_at", "deleted_at", "version"},
    "page_annotations": {"user_id", "document_id", "page_id", "content", "updated_at"},
    "page_reader_indexes": {"page_id", "document_id", "status", "source_revision", "text_hash", "layout", "payload", "error", "updated_at"},
    "reading_progress": {"user_id", "document_id", "page_id", "page_number", "updated_at"},
    "conversations": {"id", "owner_id", "payload", "sort_order", "updated_at", "deleted_at", "version"},
    "document_files": {"id", "document_id", "page_id", "role", "original_name", "storage_path", "public_url", "sha256", "size_bytes", "mime_type", "created_at", "updated_at", "deleted_at"},
    "conversation_files": {"id", "conversation_id", "original_name", "storage_path", "public_url", "sha256", "size_bytes", "mime_type", "kind", "extracted_text", "extraction_status", "warnings", "created_at", "updated_at", "deleted_at"},
    "conversation_shares": {"id", "token", "conversation_id", "selected_turn_ids", "content", "active", "created_at", "updated_at", "deleted_at"},
    "semantic_models": {"fingerprint", "payload", "created_at"},
    "semantic_sources": {"document_id", "page_id", "policy", "source_layer", "source_hash", "updated_at"},
    "semantic_chunks": {"chunk_id", "document_id", "page_id", "source_layer", "source_hash", "ordinal", "start", "end", "text", "chunker_version"},
    "semantic_vectors": {"chunk_id", "model_fingerprint", "dimensions", "vector"},
    "semantic_jobs": {"id", "page_id", "source_layer", "source_hash", "model_fingerprint", "status", "attempts", "retry_at", "lease_until", "lease_token", "error", "priority"},
    "processing_jobs": {"sequence", "document_id", "mode", "chunk_size", "phase", "status", "source_path", "checkpoint", "retry_at", "created_at", "updated_at"},
}

def _require_current_schema(connection: sqlite3.Connection) -> None:
    missing_tables = []
    missing_columns = []
    for table, required_columns in _REQUIRED_SCHEMA_COLUMNS.items():
        table_info = connection.execute(f"PRAGMA table_info({table})").fetchall()
        if not table_info:
            missing_tables.append(table)
            continue
        actual_columns = {row[1] for row in table_info}
        missing = sorted(required_columns - actual_columns)
        if missing:
            missing_columns.append(f"{table}: {', '.join(missing)}")
    if missing_tables or missing_columns:
        details = []
        if missing_tables:
            details.append(f"missing tables {', '.join(missing_tables)}")
        if missing_columns:
            details.append(f"missing columns {'; '.join(missing_columns)}")
        raise RuntimeError(f"Database schema {SCHEMA_VERSION} is incomplete: {'; '.join(details)}")

def ensure_schema(connection: sqlite3.Connection) -> None:
    existing_tables = {
        row[0]
        for row in connection.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
        ).fetchall()
    }
    if existing_tables:
        schema_row = connection.execute(
            "SELECT value FROM app_meta WHERE key = 'schema_version'"
        ).fetchone() if "app_meta" in existing_tables else None
        if schema_row is None:
            raise RuntimeError(f"Database schema_version is missing; only schema {SCHEMA_VERSION} is supported")
        try:
            schema_version = int(schema_row["value"])
        except (TypeError, ValueError) as exc:
            raise RuntimeError(f"Database schema_version is invalid; only schema {SCHEMA_VERSION} is supported") from exc
        if schema_version != SCHEMA_VERSION:
            raise RuntimeError(f"Database schema {schema_version} is unsupported; only schema {SCHEMA_VERSION} is supported")
        # 已有库也要补齐处理任务表与索引，再校验列齐全。
        retrieval.ensure_schema(connection)
        processing_scheduler.ensure_schema(connection)
        _require_current_schema(connection)
        uploads.ensure_schema(connection)
        ensure_change_log(connection)
        prune_change_log(connection)
        return
    connection.executescript(
        """
        CREATE TABLE IF NOT EXISTS app_meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS documents (
            id TEXT PRIMARY KEY,
            payload TEXT NOT NULL,
            sort_order INTEGER NOT NULL DEFAULT 0,
            updated_at TEXT NOT NULL,
            deleted_at TEXT,
            version INTEGER NOT NULL DEFAULT 1,
            owner_id INTEGER,
            visibility TEXT NOT NULL DEFAULT 'private'
        );

        CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT UNIQUE NOT NULL,
            password_hash TEXT NOT NULL,
            is_admin INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            sso_account_id TEXT,
            deleted_at TEXT
        );

        CREATE TABLE IF NOT EXISTS roles (
            account_id TEXT PRIMARY KEY,
            username TEXT NOT NULL DEFAULT '',
            role TEXT NOT NULL DEFAULT 'user'
        );

        CREATE TABLE IF NOT EXISTS document_pages (
            id TEXT PRIMARY KEY,
            document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
            page_number INTEGER NOT NULL,
            payload TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            deleted_at TEXT,
            version INTEGER NOT NULL DEFAULT 1
        );

        CREATE TABLE IF NOT EXISTS page_annotations (
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
            page_id TEXT NOT NULL REFERENCES document_pages(id) ON DELETE CASCADE,
            content TEXT NOT NULL DEFAULT '',
            updated_at TEXT NOT NULL,
            PRIMARY KEY (user_id, page_id)
        );

        CREATE TABLE IF NOT EXISTS reading_progress (
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
            page_id TEXT NOT NULL,
            page_number INTEGER NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (user_id, document_id)
        );

        CREATE TABLE IF NOT EXISTS conversations (
            id TEXT PRIMARY KEY,
            owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            payload TEXT NOT NULL,
            sort_order INTEGER NOT NULL DEFAULT 0,
            updated_at TEXT NOT NULL,
            deleted_at TEXT,
            version INTEGER NOT NULL DEFAULT 1
        );

        CREATE TABLE IF NOT EXISTS document_files (
            id TEXT PRIMARY KEY,
            document_id TEXT NOT NULL,
            page_id TEXT,
            role TEXT NOT NULL,
            original_name TEXT NOT NULL DEFAULT '',
            storage_path TEXT NOT NULL,
            public_url TEXT NOT NULL,
            sha256 TEXT NOT NULL,
            size_bytes INTEGER NOT NULL,
            mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            deleted_at TEXT
        );

        CREATE TABLE IF NOT EXISTS conversation_files (
            id TEXT PRIMARY KEY,
            conversation_id TEXT NOT NULL,
            original_name TEXT NOT NULL DEFAULT '',
            storage_path TEXT NOT NULL,
            public_url TEXT NOT NULL,
            sha256 TEXT NOT NULL,
            size_bytes INTEGER NOT NULL,
            mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
            kind TEXT NOT NULL DEFAULT 'document',
            extracted_text TEXT NOT NULL DEFAULT '',
            extraction_status TEXT NOT NULL DEFAULT 'ready',
            warnings TEXT NOT NULL DEFAULT '[]',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            deleted_at TEXT
        );

        CREATE TABLE IF NOT EXISTS conversation_shares (
            id TEXT PRIMARY KEY,
            token TEXT NOT NULL UNIQUE,
            conversation_id TEXT NOT NULL,
            selected_turn_ids TEXT NOT NULL,
            content TEXT NOT NULL DEFAULT '[]',
            active INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            deleted_at TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_documents_active_order
            ON documents(deleted_at, sort_order, updated_at);
        CREATE INDEX IF NOT EXISTS idx_document_pages_document_order
            ON document_pages(document_id, deleted_at, page_number);
        CREATE INDEX IF NOT EXISTS idx_page_annotations_document_page
            ON page_annotations(document_id, page_id, user_id);
        CREATE INDEX IF NOT EXISTS idx_conversations_active_order
            ON conversations(deleted_at, sort_order, updated_at);
        CREATE INDEX IF NOT EXISTS idx_conversations_owner_order
            ON conversations(owner_id, deleted_at, sort_order, updated_at);
        CREATE INDEX IF NOT EXISTS idx_document_files_document_role
            ON document_files(document_id, role, page_id, deleted_at);
        CREATE INDEX IF NOT EXISTS idx_document_files_hash
            ON document_files(sha256);
        CREATE INDEX IF NOT EXISTS idx_conversation_files_conversation
            ON conversation_files(conversation_id, deleted_at, updated_at);
        CREATE INDEX IF NOT EXISTS idx_conversation_files_hash
            ON conversation_files(sha256);
        CREATE INDEX IF NOT EXISTS idx_conversation_shares_conversation
            ON conversation_shares(conversation_id, active, updated_at);

        """
    )
    retrieval.ensure_schema(connection)
    processing_scheduler.ensure_schema(connection)
    reader_index.ensure_schema(connection)
    uploads.ensure_schema(connection)
    ensure_change_log(connection)
    _require_current_schema(connection)
    connection.execute(
        "INSERT INTO app_meta(key, value) VALUES('sync_version', '0')"
    )
    connection.execute(
        "INSERT INTO app_meta(key, value) VALUES('schema_version', ?)",
        (str(SCHEMA_VERSION),),
    )
    # 新数据库只初始化一名管理员。凭据属于部署配置，不能使用代码仓库中的默认值。
    if connection.execute("SELECT 1 FROM users LIMIT 1").fetchone() is None:
        admin_username = os.getenv("INITIAL_ADMIN_USERNAME", "").strip()
        admin_password = os.getenv("INITIAL_ADMIN_PASSWORD", "")
        generated = False
        if not admin_username:
            admin_username = f"admin-{secrets.token_hex(3)}"
            generated = True
        if not admin_password:
            admin_password = secrets.token_urlsafe(16)
            generated = True
        connection.execute(
            "INSERT INTO users(username,password_hash,is_admin,created_at) VALUES(?,?,1,?)",
            (admin_username, hash_password(admin_password), now_iso()),
        )
        if generated:
            print(
                f"Initial administrator created: username={admin_username} "
                f"password={admin_password}",
                flush=True,
            )
    connection.commit()

def get_or_create_local_account(connection, account: dict[str, Any]) -> dict[str, Any]:
    row = connection.execute("SELECT id, username, is_admin FROM users WHERE sso_account_id=? AND deleted_at IS NULL", (account["id"],)).fetchone()
    if row:
        return row
    username = account.get("username") or ""
    try:
        connection.execute("INSERT INTO users(username, password_hash, is_admin, created_at, sso_account_id) VALUES(?, '', 0, ?, ?)", (username, now_iso(), account["id"]))
    except sqlite3.IntegrityError:
        username = f"{username}__{account['id'][:8]}"
        connection.execute("INSERT INTO users(username, password_hash, is_admin, created_at, sso_account_id) VALUES(?, '', 0, ?, ?)", (username, now_iso(), account["id"]))
    connection.commit()
    return connection.execute("SELECT id, username, is_admin FROM users WHERE sso_account_id=? AND deleted_at IS NULL", (account["id"],)).fetchone()


def current_user() -> dict[str, Any]:
    user = _current_user.get()
    if not user:
        raise HTTPException(status_code=401, detail="请先登录")
    return user

def hash_password(password: str) -> str:
    return hashlib.sha256(password.encode()).hexdigest()


def purge_sessions_for(user_id: int) -> None:
    """注销某用户当前持有的全部登录会话，权限/删除变更后立即生效。"""
    for token in [t for t, u in SESSIONS.items() if u.get("id") == user_id]:
        SESSIONS.pop(token, None)


def create_session(user: dict[str, Any]) -> str:
    token = os.urandom(24).hex()
    SESSIONS[token] = user
    return token


def require_admin(user: dict[str, Any]) -> None:
    if not user["isAdmin"]:
        raise HTTPException(status_code=403, detail="需要管理员权限")


def ensure_admin_remains(connection: sqlite3.Connection) -> None:
    admin_count = connection.execute("SELECT COUNT(*) AS n FROM users WHERE is_admin=1").fetchone()["n"]
    if admin_count <= 1:
        raise HTTPException(status_code=400, detail="至少需要保留一名管理员")


def get_sync_version(connection: sqlite3.Connection) -> int:
    row = connection.execute(
        "SELECT value FROM app_meta WHERE key = 'sync_version'"
    ).fetchone()
    return int(row["value"]) if row else 0


def bump_sync_version(connection: sqlite3.Connection) -> int:
    version = get_sync_version(connection) + 1
    connection.execute(
        "UPDATE app_meta SET value = ? WHERE key = 'sync_version'",
        (str(version),),
    )
    return version


CHANGE_LOG_RETENTION_SECONDS = 30 * 86400


def ensure_change_log(connection: sqlite3.Connection) -> None:
    connection.execute(
        """
        CREATE TABLE IF NOT EXISTS change_log (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            entity TEXT NOT NULL,
            entity_id TEXT NOT NULL,
            document_id TEXT,
            op TEXT NOT NULL,
            changed_at TEXT NOT NULL
        )
        """
    )
    connection.execute(
        "CREATE INDEX IF NOT EXISTS idx_change_log_document "
        "ON change_log(document_id, seq)"
    )
    connection.execute(
        "CREATE INDEX IF NOT EXISTS idx_change_log_changed_at "
        "ON change_log(changed_at)"
    )


def record_change(
    connection: sqlite3.Connection,
    entity: str,
    entity_id: str,
    *,
    document_id: str | None = None,
    op: str = "upsert",
    timestamp: str | None = None,
) -> None:
    connection.execute(
        "INSERT INTO change_log(entity, entity_id, document_id, op, changed_at) "
        "VALUES(?, ?, ?, ?, ?)",
        (entity, str(entity_id), document_id, op, timestamp or now_iso()),
    )


def change_cursor(connection: sqlite3.Connection) -> int:
    row = connection.execute(
        "SELECT COALESCE(MAX(seq), 0) AS cursor FROM change_log"
    ).fetchone()
    return int(row["cursor"])


def prune_change_log(connection: sqlite3.Connection) -> None:
    row = connection.execute(
        "SELECT value FROM app_meta WHERE key = 'change_log_pruned_at'"
    ).fetchone()
    now = time.time()
    if row:
        try:
            if now - float(row["value"]) < 86400:
                return
        except (TypeError, ValueError):
            pass
    cutoff = datetime.fromtimestamp(
        now - CHANGE_LOG_RETENTION_SECONDS, tz=timezone.utc
    ).isoformat()
    connection.execute("DELETE FROM change_log WHERE changed_at < ?", (cutoff,))
    connection.execute(
        "INSERT OR REPLACE INTO app_meta(key, value) VALUES('change_log_pruned_at', ?)",
        (str(now),),
    )
    connection.commit()


def json_dump(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def json_load(value: str) -> Any:
    return json.loads(value)


def safe_part(value: str, fallback: str = "item") -> str:
    cleaned = re.sub(r"[^0-9A-Za-z._-]+", "-", value.strip())
    cleaned = cleaned.strip(".-")
    return cleaned[:80] or fallback


def extension_for_mime(mime_type: str, original_name: str = "") -> str:
    suffix = Path(original_name).suffix.lower()
    if suffix:
        return suffix

    if mime_type == "image/jpeg":
        return ".jpg"

    return mimetypes.guess_extension(mime_type) or ".bin"


def parse_data_url(value: str) -> tuple[str, bytes] | None:
    match = DATA_URL_RE.match(value or "")
    if not match:
        return None

    mime_type = match.group("mime") or "application/octet-stream"
    try:
        content = base64.b64decode(match.group("data"), validate=True)
    except (binascii.Error, ValueError):
        return None

    return mime_type, content


def relative_storage_path(
    document_id: str,
    role: str,
    digest: str,
    mime_type: str,
    original_name: str = "",
    page_id: str = "",
) -> Path:
    suffix = extension_for_mime(mime_type, original_name)
    role_part = safe_part(role, "asset")
    doc_part = safe_part(document_id, "document")
    if page_id:
        page_part = safe_part(page_id, "page")
        return Path(doc_part) / role_part / page_part / f"{digest[:16]}{suffix}"

    return Path(doc_part) / role_part / f"{digest[:16]}{suffix}"


def public_file_url(storage_path: str | Path) -> str:
    quoted = quote(Path(storage_path).as_posix(), safe="/")
    return f"{PUBLIC_BASE_URL}/files/{quoted}"


def document_source_pdf(connection: sqlite3.Connection, document_id: str) -> Path | None:
    """文献原件的 PDF 路径；阅读索引用它取文字层的字级坐标。"""
    try:
        row = connection.execute(
            "SELECT storage_path FROM document_files WHERE document_id=? AND role='source' "
            "AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 1",
            (document_id,),
        ).fetchone()
        if not row or not row["storage_path"]:
            return None
        path = (FILE_STORAGE_DIR / row["storage_path"]).resolve()
        if path.suffix.lower() != ".pdf" or not path.is_relative_to(FILE_STORAGE_DIR.resolve()):
            return None
        return path if path.is_file() else None
    except (OSError, sqlite3.Error, TypeError, ValueError):
        return None


def write_asset_file(
    content: bytes,
    document_id: str,
    role: str,
    mime_type: str,
    original_name: str = "",
    page_id: str = "",
) -> dict[str, Any]:
    digest = hashlib.sha256(content).hexdigest()
    storage_path = relative_storage_path(
        document_id,
        role,
        digest,
        mime_type,
        original_name,
        page_id,
    )
    target = FILE_STORAGE_DIR / storage_path
    target.parent.mkdir(parents=True, exist_ok=True)
    if not target.exists():
        target.write_bytes(content)

    return {
        "storagePath": storage_path.as_posix(),
        "url": public_file_url(storage_path),
        "sha256": digest,
        "size": len(content),
        "mimeType": mime_type,
        "fileName": original_name,
    }


def upsert_file_record(
    connection: sqlite3.Connection,
    *,
    document_id: str,
    role: str,
    asset: dict[str, Any],
    timestamp: str,
    page_id: str = "",
) -> dict[str, Any]:
    file_id = f"{document_id}:{page_id}:{role}"
    existing = connection.execute(
        "SELECT id, created_at FROM document_files WHERE id = ?",
        (file_id,),
    ).fetchone()
    created_at = existing["created_at"] if existing else timestamp
    public_url = public_file_url(asset["storagePath"])

    connection.execute(
        """
        INSERT INTO document_files(
            id, document_id, page_id, role, original_name, storage_path, public_url,
            sha256, size_bytes, mime_type, created_at, updated_at, deleted_at
        )
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
        ON CONFLICT(id) DO UPDATE SET
            document_id = excluded.document_id,
            page_id = excluded.page_id,
            role = excluded.role,
            original_name = excluded.original_name,
            storage_path = excluded.storage_path,
            public_url = excluded.public_url,
            sha256 = excluded.sha256,
            size_bytes = excluded.size_bytes,
            mime_type = excluded.mime_type,
            updated_at = excluded.updated_at,
            deleted_at = NULL
        """,
        (
            file_id,
            document_id,
            page_id or None,
            role,
            asset.get("fileName") or "",
            asset["storagePath"],
            public_url,
            asset["sha256"],
            int(asset["size"]),
            asset["mimeType"],
            created_at,
            timestamp,
        ),
    )

    return {
        "id": file_id,
        "role": role,
        "pageId": page_id,
        "fileName": asset.get("fileName") or "",
        "path": asset["storagePath"],
        "url": public_url,
        "sha256": asset["sha256"],
        "size": int(asset["size"]),
        "mimeType": asset["mimeType"],
        "updatedAt": timestamp,
    }


def store_data_url_asset(
    connection: sqlite3.Connection,
    *,
    document_id: str,
    role: str,
    data_url: str,
    timestamp: str,
    original_name: str = "",
    page_id: str = "",
) -> dict[str, Any] | None:
    parsed = parse_data_url(data_url)
    if not parsed:
        return None

    mime_type, content = parsed
    asset = write_asset_file(content, document_id, role, mime_type, original_name, page_id)
    return upsert_file_record(
        connection,
        document_id=document_id,
        page_id=page_id,
        role=role,
        asset=asset,
        timestamp=timestamp,
    )


def public_asset(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "role": row["role"],
        "pageId": row["page_id"] or "",
        "fileName": row["original_name"] or "",
        "path": row["storage_path"],
        "url": public_file_url(row["storage_path"]),
        "sha256": row["sha256"],
        "size": row["size_bytes"],
        "mimeType": row["mime_type"],
        "updatedAt": row["updated_at"],
    }


def upsert_conversation_file_record(
    connection: sqlite3.Connection,
    *,
    attachment_id: str,
    conversation_id: str,
    asset: dict[str, Any],
    extraction: dict[str, Any],
    timestamp: str,
) -> dict[str, Any]:
    existing = connection.execute(
        "SELECT created_at FROM conversation_files WHERE id = ?",
        (attachment_id,),
    ).fetchone()
    created_at = existing["created_at"] if existing else timestamp
    extraction_status = "processing" if extraction.get("needsOcr") else (
        "ready" if str(extraction.get("text") or "").strip() else "failed"
    )
    warnings = [str(value) for value in extraction.get("warnings") or [] if str(value)]
    public_url = public_file_url(asset["storagePath"])

    connection.execute(
        """
        INSERT INTO conversation_files(
            id, conversation_id, original_name, storage_path, public_url, sha256,
            size_bytes, mime_type, kind, extracted_text, extraction_status, warnings,
            created_at, updated_at, deleted_at
        )
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
        ON CONFLICT(id) DO UPDATE SET
            conversation_id = excluded.conversation_id,
            original_name = excluded.original_name,
            storage_path = excluded.storage_path,
            public_url = excluded.public_url,
            sha256 = excluded.sha256,
            size_bytes = excluded.size_bytes,
            mime_type = excluded.mime_type,
            kind = excluded.kind,
            extracted_text = excluded.extracted_text,
            extraction_status = excluded.extraction_status,
            warnings = excluded.warnings,
            updated_at = excluded.updated_at,
            deleted_at = NULL
        """,
        (
            attachment_id,
            conversation_id,
            asset.get("fileName") or "",
            asset["storagePath"],
            public_url,
            asset["sha256"],
            int(asset["size"]),
            asset["mimeType"],
            extraction.get("kind") or "document",
            str(extraction.get("text") or "")[:60_000],
            extraction_status,
            json_dump(warnings),
            created_at,
            timestamp,
        ),
    )
    row = connection.execute(
        "SELECT * FROM conversation_files WHERE id = ?",
        (attachment_id,),
    ).fetchone()
    return public_conversation_file(row)


def public_conversation_file(row: sqlite3.Row) -> dict[str, Any]:
    try:
        warnings = json_load(row["warnings"] or "[]")
    except (json.JSONDecodeError, TypeError):
        warnings = []
    return {
        "id": row["id"],
        "conversationId": row["conversation_id"],
        "fileName": row["original_name"] or "",
        "fileUrl": public_file_url(row["storage_path"]),
        "filePath": row["storage_path"],
        "fileHash": row["sha256"],
        "fileSize": row["size_bytes"],
        "fileType": row["mime_type"],
        "kind": row["kind"],
        "extractedText": row["extracted_text"],
        "status": row["extraction_status"],
        "warnings": warnings if isinstance(warnings, list) else [],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


def rehydrate_conversation_files(connection: sqlite3.Connection, conversation: dict[str, Any]) -> dict[str, Any]:
    conversation_id = str(conversation.get("id") or "").strip()
    attachments = conversation.get("attachments") if isinstance(conversation.get("attachments"), list) else []
    if not conversation_id or not attachments:
        return conversation

    rows = connection.execute(
        """
        SELECT * FROM conversation_files
        WHERE conversation_id = ? AND deleted_at IS NULL
        ORDER BY created_at ASC
        """,
        (conversation_id,),
    ).fetchall()
    records = {row["id"]: public_conversation_file(row) for row in rows}
    conversation["attachments"] = [
        {**attachment, **records.get(str(attachment.get("id") or ""), {})}
        for attachment in attachments
        if isinstance(attachment, dict)
    ]
    return conversation


def document_page_map(document: dict[str, Any]) -> dict[str, dict[str, Any]]:
    return {str(page.get("id") or ""): page for page in document.get("pages") or []
            if isinstance(page, dict) and page.get("id")}


def apply_asset_to_document(document: dict[str, Any], asset: dict[str, Any],
                            pages_by_id: dict[str, dict[str, Any]] | None = None) -> None:
    role = asset["role"]
    if role == "source":
        document["sourceFile"] = asset
        document["filePath"] = asset["path"]
        document["fileUrl"] = asset["url"]
        document["fileHash"] = asset["sha256"]
        document["fileMimeType"] = asset["mimeType"]
        document["fileSize"] = asset["size"]
        return

    if role == "cover":
        document["coverImageUrl"] = asset["url"]
        document["coverImageFile"] = asset
        if str(document.get("coverImageDataUrl") or "").startswith("data:"):
            document["coverImageDataUrl"] = ""
        return

    if role.startswith("page-visual:"):
        visual_id = role.removeprefix("page-visual:")
        pages_by_id = pages_by_id if pages_by_id is not None else document_page_map(document)
        page = pages_by_id.get(str(asset.get("pageId") or ""))
        if page is not None:
            for visual in page.get("visuals") or []:
                if visual.get("id") == visual_id:
                    visual.update(asset=asset, url=asset["url"])
                    visual.pop("imageDataUrl", None)
        return

    if role == "page-image":
        pages_by_id = pages_by_id if pages_by_id is not None else document_page_map(document)
        page = pages_by_id.get(str(asset.get("pageId") or ""))
        if page is not None:
            page["imageUrl"] = asset["url"]
            page["imageFile"] = asset
            page["imageHash"] = asset["sha256"]
            page["imageMimeType"] = asset["mimeType"]
            page["imageSize"] = asset["size"]
            if str(page.get("imageDataUrl") or "").startswith("data:"):
                page["imageDataUrl"] = ""


def materialize_document_assets(
    connection: sqlite3.Connection,
    document_id: str,
    document: dict[str, Any],
    timestamp: str,
    page_ids: set[str] | None = None,
) -> None:
    """把内嵌的 data URL 落盘为文件资产。

    `page_ids` 非空时只处理这些页，供调度器每阶段完成时增量保存使用；
    默认 None 表示全量（浏览器的整本推送、下载副本等）。
    """
    pages_by_id = document_page_map(document)
    cover_data_url = str(document.get("coverImageDataUrl") or "")
    if cover_data_url.startswith("data:"):
        asset = store_data_url_asset(
            connection,
            document_id=document_id,
            role="cover",
            data_url=cover_data_url,
            original_name=f"{document.get('fileName') or document_id}-cover.jpg",
            timestamp=timestamp,
        )
        if asset:
            apply_asset_to_document(document, asset, pages_by_id)

    for page in document.get("pages") or []:
        page_id = str(page.get("id") or "").strip()
        if not page_id:
            continue
        if page_ids is not None and page_id not in page_ids:
            continue
        image_data_url = str(page.get("imageDataUrl") or "")
        if image_data_url.startswith("data:"):
            asset = store_data_url_asset(connection, document_id=document_id, page_id=page_id,
                role="page-image", data_url=image_data_url,
                original_name=page.get("imageName") or f"page-{page.get('pageNumber') or ''}.png", timestamp=timestamp)
            if asset:
                apply_asset_to_document(document, asset, pages_by_id)
        active_roles = set()
        for visual in page.get("visuals") or []:
            role = "page-visual:" + str(visual["id"])
            if visual.get("status") == "ready":
                active_roles.add(role)
            image_data = visual.get("imageDataUrl", "")
            visual.pop("resourceRef", None)
            if image_data:
                asset = store_data_url_asset(connection, document_id=document_id, page_id=page_id,
                    role=role, data_url=image_data, original_name=f"{visual['id']}.png", timestamp=timestamp)
                if not asset:
                    raise ValueError("图表图像无法保存")
                apply_asset_to_document(document, asset, pages_by_id)
        if page.get("visualsExtracted"):
            for row in connection.execute("SELECT id,role FROM document_files WHERE document_id=? AND page_id=? AND role LIKE 'page-visual:%' AND deleted_at IS NULL", (document_id, page_id)):
                if row["role"] not in active_roles:
                    connection.execute("UPDATE document_files SET deleted_at=? WHERE id=?", (timestamp, row["id"]))


def rehydrate_document_assets(connection: sqlite3.Connection, document: dict[str, Any]) -> dict[str, Any]:
    document_id = str(document.get("id") or "").strip()
    if not document_id:
        return document

    rows = connection.execute(
        """
        SELECT *
        FROM document_files
        WHERE document_id = ? AND deleted_at IS NULL
        ORDER BY role ASC, page_id ASC
        """,
        (document_id,),
    ).fetchall()

    pages_by_id = document_page_map(document) if document.get("pages") else None
    for row in rows:
        apply_asset_to_document(document, public_asset(row), pages_by_id)

    return document


def load_document_pages(connection: sqlite3.Connection, document_id: str) -> list[dict[str, Any]]:
    """页正文只存在 document_pages；documents.payload 不内嵌 pages。"""
    return [json_load(row["payload"]) for row in connection.execute(
        "SELECT payload FROM document_pages WHERE document_id=? AND deleted_at IS NULL ORDER BY page_number",
        (str(document_id),))]


def attach_document_pages(connection: sqlite3.Connection, document: dict[str, Any]) -> dict[str, Any]:
    document["pages"] = load_document_pages(connection, document.get("id"))
    return document


def document_payload(document: dict[str, Any]) -> str:
    """写入 documents.payload 时去掉页列表，避免每次阶段完成都重写整本正文。"""
    return json_dump({key: value for key, value in document.items() if key != "pages"})


_PAGE_TEXT_FIELDS = ("ocrText", "normalizedText", "punctuationDraftText", "punctuatedText")
_PAGE_BULK_FIELDS = frozenset(_PAGE_TEXT_FIELDS) | {"visuals", "imageFile", "imageHash", "readerIndexTextHash",
                                        "outlineItems", "punctuationDraftOutline", "ocr"}


def page_index_entry(page: dict[str, Any]) -> dict[str, Any]:
    """页索引：保留页码、状态、图片与进度，去掉正文与大体积图表数据。"""
    entry = {key: value for key, value in page.items() if key not in _PAGE_BULK_FIELDS}
    text = page.get("punctuatedText") or page.get("ocrText") or ""
    entry["hasText"] = bool(text)
    entry["textLength"] = len(text)
    entry["hasProcessedText"] = bool(page.get("punctuatedText"))
    # 索引条目本身没有正文，客户端按页懒加载后再置为 True。
    entry["__textLoaded"] = False
    return entry


_PAGE_INDEX_BULK_PATHS = ", ".join(f"'$.{name}'" for name in sorted(_PAGE_BULK_FIELDS))
_PAGE_INDEX_SQL = f"""
    SELECT document_id,
           json_remove(payload, {_PAGE_INDEX_BULK_PATHS}) AS payload,
           CASE WHEN length(COALESCE(json_extract(payload,'$.punctuatedText'),''))>0
                  OR length(COALESCE(json_extract(payload,'$.ocrText'),''))>0
                THEN 1 ELSE 0 END AS has_text,
           length(COALESCE(NULLIF(json_extract(payload,'$.punctuatedText'),''),
                           json_extract(payload,'$.ocrText'), '')) AS text_length,
           CASE WHEN length(COALESCE(json_extract(payload,'$.punctuatedText'),''))>0
                THEN 1 ELSE 0 END AS has_processed
    FROM document_pages
    WHERE deleted_at IS NULL AND document_id IN (%s)
    ORDER BY page_number
"""


def load_page_indexes(connection: sqlite3.Connection, document_ids: list[str]) -> dict[str, list[dict[str, Any]]]:
    """SQL 端剔除页正文等大字段后返回页索引，避免整本解析巨型 JSON。"""
    grouped: dict[str, list[dict[str, Any]]] = {}
    values = [str(value) for value in document_ids if str(value)]
    for start in range(0, len(values), 400):
        chunk = values[start:start + 400]
        placeholders = ",".join("?" for _ in chunk)
        for row in connection.execute(_PAGE_INDEX_SQL % placeholders, chunk):
            page = json_load(row["payload"])
            page["hasText"] = bool(row["has_text"])
            page["textLength"] = int(row["text_length"] or 0)
            page["hasProcessedText"] = bool(row["has_processed"])
            # 索引条目本身没有正文，客户端按页懒加载后再置为 True。
            page["__textLoaded"] = False
            grouped.setdefault(row["document_id"], []).append(page)
    return grouped


def active_payloads(
    connection: sqlite3.Connection,
    table: Literal["documents", "conversations"],
    user: dict[str, Any] | None = None,
    entity_ids: list[str] | None = None,
    include_pages: bool = True,
    rehydrate_assets: bool = True,
) -> list[dict[str, Any]]:
    where = f"{table}.deleted_at IS NULL"
    params: list[Any] = []
    if table == "documents" and user:
        where += " AND (documents.visibility = 'public' OR documents.owner_id = ?)"
        params.append(user["id"])
    if table == "conversations":
        if not user:
            return []
        where += " AND conversations.owner_id = ?"
        params.append(user["id"])
    if entity_ids is not None:
        values = [str(value) for value in entity_ids if str(value)]
        if not values:
            return []
        where += f" AND {table}.id IN ({','.join('?' for _ in values)})"
        params.extend(values)
    columns = "payload, owner_id"
    if table == "documents":
        columns = "documents.payload, documents.owner_id, users.username AS owner_username"
        table_expression = "documents LEFT JOIN users ON users.id = documents.owner_id"
    else:
        table_expression = table
    rows = connection.execute(
        f"""
        SELECT {columns}
        FROM {table_expression}
        WHERE {where}
        ORDER BY sort_order ASC, updated_at DESC
        """, params).fetchall()
    payloads = [json_load(row["payload"]) for row in rows]
    if table == "documents":
        document_ids = [str(payload.get("id") or "") for payload in payloads]
        pages_by_document: dict[str, list[dict[str, Any]]] = {}
        if include_pages:
            for start in range(0, len(document_ids), 400):
                chunk = [value for value in document_ids[start:start + 400] if value]
                if not chunk:
                    continue
                placeholders = ",".join("?" for _ in chunk)
                for page_row in connection.execute(
                    f"SELECT document_id,payload FROM document_pages WHERE deleted_at IS NULL "
                    f"AND document_id IN ({placeholders}) ORDER BY page_number", chunk):
                    pages_by_document.setdefault(page_row["document_id"], []).append(json_load(page_row["payload"]))
            for payload in payloads:
                payload["pages"] = pages_by_document.get(str(payload.get("id") or ""), [])
        result = []
        for row, payload in zip(rows, payloads):
            provenance = payload.pop("provenance", {})
            payload.pop("creator", None)
            payload.pop("modifier", None)
            is_owner = bool(user and row["owner_id"] == user.get("id"))
            payload["ownerId"] = row["owner_id"] if is_owner else None
            payload["canEdit"] = is_owner
            if provenance.get("creator"):
                payload["creator"] = provenance["creator"]
            elif row["owner_username"]:
                payload["creator"] = {"username": row["owner_username"]}
            if provenance.get("modifier"):
                payload["modifier"] = provenance["modifier"]
            result.append(rehydrate_document_assets(connection, payload) if rehydrate_assets else payload)
        return result
    shares: dict[str, sqlite3.Row] = {}
    conversation_ids = [str(payload.get("id") or "") for payload in payloads]
    for start in range(0, len(conversation_ids), 400):
        chunk = [value for value in conversation_ids[start:start + 400] if value]
        if not chunk:
            continue
        placeholders = ",".join("?" for _ in chunk)
        for share in connection.execute(
            "SELECT conversation_id, token, selected_turn_ids, active, updated_at FROM conversation_shares "
            f"WHERE conversation_id IN ({placeholders}) AND active = 1 AND deleted_at IS NULL",
            chunk,
        ):
            shares[str(share["conversation_id"])] = share
    result = []
    for row, payload in zip(rows, payloads):
        payload["ownerId"] = row["owner_id"]
        payload = rehydrate_conversation_files(connection, payload)
        share = shares.get(str(payload.get("id") or ""))
        if share:
            payload["share"] = {
                "token": share["token"],
                "selectedTurnIds": json_load(share["selected_turn_ids"]),
                "active": True,
                "updatedAt": share["updated_at"],
            }
        else:
            payload["share"] = None
        result.append(payload)
    return result

def load_changed_pages(
    connection: sqlite3.Connection,
    page_ids: list[str],
    user: dict[str, Any] | None,
) -> list[dict[str, Any]]:
    """按页 id 取变更页负载，可见性与文档列表保持一致。"""
    values = [str(value) for value in page_ids if str(value)]
    if not values:
        return []
    owner_id = user["id"] if user else -1
    entries: list[dict[str, Any]] = []
    for start in range(0, len(values), 400):
        chunk = values[start:start + 400]
        placeholders = ",".join("?" for _ in chunk)
        rows = connection.execute(
            f"""
            SELECT document_pages.document_id AS document_id, document_pages.payload AS payload
            FROM document_pages
            JOIN documents ON documents.id = document_pages.document_id
            WHERE document_pages.id IN ({placeholders})
              AND document_pages.deleted_at IS NULL
              AND documents.deleted_at IS NULL
              AND (documents.visibility = 'public' OR documents.owner_id = ?)
            """,
            (*chunk, owner_id),
        ).fetchall()
        grouped: dict[str, list[dict[str, Any]]] = {}
        for row in rows:
            grouped.setdefault(row["document_id"], []).append(json_load(row["payload"]))
        for document_id, pages in grouped.items():
            rehydrate_document_assets(connection, {"id": document_id, "pages": pages})
            for page in pages:
                entries.append({"documentId": document_id, "page": page})
    return entries


def upsert_documents(connection: sqlite3.Connection, documents: list[dict[str, Any]], timestamp: str, user: dict[str, Any]) -> None:
    for sort_order, document in enumerate(documents):
        document_id = str(document.get("id") or "").strip()
        if not document_id:
            continue

        existing = connection.execute(
            "SELECT version, owner_id, payload, sort_order, deleted_at, visibility FROM documents WHERE id = ?",
            (document_id,),
        ).fetchone()
        if existing and existing["owner_id"] != user["id"]:
            continue

        raw_document = dict(document)
        # 本地只持有页索引时不能拿空正文覆盖服务端页，也无需读出服务端整本页。
        pages_loaded = raw_document.pop("__pagesLoaded", True) is not False
        stored_document = processing_scheduler.preserve_server_fields(
            connection, raw_document, include_pages=pages_loaded)
        # 创建者/修改者归属由服务端维护：同步请求不能新增、修改或清除。
        for field in ("creator", "modifier", "provenance"):
            stored_document.pop(field, None)
        if existing:
            provenance = json_load(existing["payload"]).get("provenance")
            if provenance:
                stored_document["provenance"] = provenance
        if existing and pages_loaded:
            server_pages = {page["id"]: page for page in load_document_pages(connection, document_id)}
            for page in stored_document.get("pages") or []:
                old_page = server_pages.get(page.get("id"), {})
                for key in ("visuals", "visualsExtracted"):
                    if key in old_page:
                        page[key] = old_page[key]
        stored_document.pop("ownerId", None)
        stored_document.pop("canEdit", None)
        if pages_loaded:
            materialize_document_assets(connection, document_id, stored_document, timestamp)
            loaded_pages = stored_document.get("pages") or []
            source_pdf = document_source_pdf(connection, document_id) if loaded_pages else None
            with reader_index.open_pdf_document(source_pdf) as pdf_document:
                for page in loaded_pages:
                    reader_index.reconcile_reader_index(connection, document_id, page, timestamp,
                                                        source_pdf=source_pdf, pdf_document=pdf_document)
        else:
            stored_document.pop("pages", None)
        payload = document_payload(stored_document)

        visibility = "public" if stored_document.get("visibility") == "public" else "private"
        unchanged = (existing is not None and existing["deleted_at"] is None
                     and existing["payload"] == payload and existing["sort_order"] == sort_order
                     and existing["visibility"] == visibility)
        if existing and not unchanged:
            connection.execute(
                """
                UPDATE documents
                SET payload = ?, sort_order = ?, updated_at = ?, deleted_at = NULL, version = version + 1, visibility = ?, owner_id = ?
                WHERE id = ? AND owner_id = ?
                """,
                (payload, sort_order, timestamp, visibility, user["id"], document_id, user["id"]),
            )
        elif existing is None:
            connection.execute(
                """
                INSERT INTO documents(id, payload, sort_order, updated_at, deleted_at, version, owner_id, visibility)
                VALUES(?, ?, ?, ?, NULL, 1, ?, ?)
                """,
                (document_id, payload, sort_order, timestamp, user["id"], visibility),
            )

        if existing is None or existing["payload"] != payload:
            record_change(connection, "document", document_id, timestamp=timestamp)
        if pages_loaded:
            upsert_document_pages(connection, document_id, stored_document.get("pages") or [], timestamp)


def upsert_document_pages(
    connection: sqlite3.Connection,
    document_id: str,
    pages: list[dict[str, Any]],
    timestamp: str,
    sweep: bool = True,
) -> None:
    """写入页行。`sweep=False` 时不排查已删除页，也不做空间回收。

    调度器每个阶段只传发生变化的那一页，避免把整本文献的每一页都重写一遍。
    """
    incoming_ids: set[str] = set()

    for page in pages:
        page_id = str(page.get("id") or "").strip()
        if not page_id:
            continue

        incoming_ids.add(page_id)
        page_number = int(page.get("pageNumber") or 0)
        payload = json_dump(page)
        existing = connection.execute(
            "SELECT version, document_id, payload, deleted_at FROM document_pages WHERE id = ?",
            (page_id,),
        ).fetchone()
        if existing and existing["document_id"] != document_id:
            continue
        if existing and existing["deleted_at"] is None and existing["payload"] == payload:
            continue

        if existing:
            connection.execute(
                """
                UPDATE document_pages
                SET document_id = ?, page_number = ?, payload = ?, updated_at = ?, deleted_at = NULL, version = version + 1
                WHERE id = ?
                """,
                (document_id, page_number, payload, timestamp, page_id),
            )
        else:
            connection.execute(
                """
                INSERT INTO document_pages(id, document_id, page_number, payload, updated_at, deleted_at, version)
                VALUES(?, ?, ?, ?, ?, NULL, 1)
                """,
                (page_id, document_id, page_number, payload, timestamp),
            )

        retrieval.reconcile_page(connection, document_id, page, timestamp)
        record_change(
            connection, "page", page_id,
            document_id=document_id, timestamp=timestamp,
        )

    if not sweep:
        return

    rows = connection.execute(
        "SELECT id FROM document_pages WHERE document_id = ? AND deleted_at IS NULL",
        (document_id,),
    ).fetchall()
    for row in rows:
        page_id = row["id"]
        if page_id not in incoming_ids:
            connection.execute(
                "UPDATE document_pages SET deleted_at = ?, updated_at = ?, version = version + 1 WHERE id = ?",
                (timestamp, timestamp, page_id),
            )
            record_change(
                connection, "page", page_id,
                document_id=document_id, op="delete", timestamp=timestamp,
            )

    retrieval.cleanup_deleted(connection)


def upsert_conversations(connection: sqlite3.Connection, conversations: list[dict[str, Any]], timestamp: str, user: dict[str, Any]) -> None:
    for sort_order, conversation in enumerate(conversations):
        conversation_id = str(conversation.get("id") or "").strip()
        if not conversation_id:
            continue

        existing = connection.execute(
            "SELECT version, owner_id, payload, sort_order, deleted_at FROM conversations WHERE id = ?",
            (conversation_id,),
        ).fetchone()
        if existing and existing["owner_id"] != user["id"]:
            continue
        stored = dict(conversation)
        stored.pop("ownerId", None)
        stored.pop("share", None)
        payload = json_dump(stored)

        unchanged = (existing is not None and existing["deleted_at"] is None
                     and existing["payload"] == payload and existing["sort_order"] == sort_order)
        if existing and not unchanged:
            connection.execute(
                """
                UPDATE conversations
                SET payload = ?, sort_order = ?, updated_at = ?, deleted_at = NULL, version = version + 1
                WHERE id = ? AND owner_id = ?
                """,
                (payload, sort_order, timestamp, conversation_id, user["id"]),
            )
        elif existing is None:
            connection.execute(
                """
                INSERT INTO conversations(id, owner_id, payload, sort_order, updated_at, deleted_at, version)
                VALUES(?, ?, ?, ?, ?, NULL, 1)
                """,
                (conversation_id, user["id"], payload, sort_order, timestamp),
            )

        if existing is None or existing["payload"] != payload:
            record_change(connection, "conversation", conversation_id, timestamp=timestamp)

        attachments = conversation.get("attachments") if isinstance(conversation.get("attachments"), list) else []
        active_attachment_ids: set[str] = set()
        for attachment in attachments:
            if not isinstance(attachment, dict):
                continue
            attachment_id = str(attachment.get("id") or "").strip()
            if not attachment_id:
                continue
            active_attachment_ids.add(attachment_id)
            connection.execute(
                """
                UPDATE conversation_files
                SET extracted_text = ?, extraction_status = ?, warnings = ?, updated_at = ?, deleted_at = NULL
                WHERE id = ? AND conversation_id = ?
                """,
                (
                    str(attachment.get("extractedText") or "")[:60_000],
                    str(attachment.get("status") or "ready"),
                    json_dump([str(value) for value in attachment.get("warnings") or [] if str(value)]),
                    timestamp,
                    attachment_id,
                    conversation_id,
                ),
            )

        file_rows = connection.execute(
            "SELECT id FROM conversation_files WHERE conversation_id = ? AND deleted_at IS NULL",
            (conversation_id,),
        ).fetchall()
        for row in file_rows:
            if row["id"] not in active_attachment_ids:
                connection.execute(
                    "UPDATE conversation_files SET deleted_at = ?, updated_at = ? WHERE id = ?",
                    (timestamp, timestamp, row["id"]),
                )

def soft_delete_entities(
    connection: sqlite3.Connection,
    table: Literal["documents", "conversations"],
    entity_ids: list[str],
    timestamp: str,
    user: dict[str, Any] | None = None,
) -> None:
    for entity_id in {str(value).strip() for value in entity_ids if str(value).strip()}:
        if table == "conversations" and not user:
            raise HTTPException(status_code=401, detail="authentication required")
        owner_clause = " AND owner_id = ?" if user else ""
        params: tuple[Any, ...] = (timestamp, timestamp, entity_id) + ((user["id"],) if owner_clause else ())
        cursor = connection.execute(f"UPDATE {table} SET deleted_at = ?, updated_at = ?, version = version + 1 WHERE id = ?{owner_clause}", params)

        if user and cursor.rowcount == 0:
            continue

        if table == "documents":
            record_change(
                connection, "document", entity_id,
                op="delete", timestamp=timestamp,
            )
            connection.execute("UPDATE processing_jobs SET status='cancelled',updated_at=? WHERE document_id=?", (timestamp, entity_id))
            removed_pages = connection.execute(
                "SELECT id FROM document_pages WHERE document_id = ? AND deleted_at IS NULL",
                (entity_id,),
            ).fetchall()
            connection.execute(
                "UPDATE document_pages SET deleted_at = ?, updated_at = ?, version = version + 1 WHERE document_id = ? AND deleted_at IS NULL",
                (timestamp, timestamp, entity_id),
            )
            for page_row in removed_pages:
                record_change(
                    connection, "page", page_row["id"],
                    document_id=entity_id, op="delete", timestamp=timestamp,
                )
            connection.execute(
                "UPDATE document_files SET deleted_at = ?, updated_at = ? WHERE document_id = ? AND deleted_at IS NULL",
                (timestamp, timestamp, entity_id),
            )
        else:
            record_change(
                connection, "conversation", entity_id,
                op="delete", timestamp=timestamp,
            )
            connection.execute(
                "UPDATE conversation_files SET deleted_at = ?, updated_at = ? WHERE conversation_id = ? AND deleted_at IS NULL",
                (timestamp, timestamp, entity_id),
            )

    if table == "documents":
        retrieval.cleanup_deleted(connection)


def load_shelf(connection: sqlite3.Connection, user: dict[str, Any] | None) -> dict[str, Any]:
    if not user:
        return {"folders": [], "order": []}
    row = connection.execute(
        "SELECT value FROM app_meta WHERE key = ?", (f"shelf.user-{user['id']}",)
    ).fetchone()
    return normalize_shelf(json.loads(row["value"]), owned_shelf_document_ids(connection, user)) if row else {"folders": [], "order": []}


def normalize_shelf(value: dict[str, Any], document_ids: list[str]) -> dict[str, Any]:
    visible_ids = set(document_ids)
    assigned: set[str] = set()
    by_id: dict[str, dict[str, Any]] = {}
    for source in value.get("folders", []) if isinstance(value.get("folders"), list) else []:
        if not isinstance(source, dict):
            continue
        folder_id = source.get("id")
        if not isinstance(folder_id, str) or not folder_id or folder_id in by_id:
            continue
        members = []
        for document_id in source.get("documentIds", []) if isinstance(source.get("documentIds"), list) else []:
            if isinstance(document_id, str) and document_id in visible_ids and document_id not in assigned:
                assigned.add(document_id)
                members.append(document_id)
        name = source.get("name")
        by_id[folder_id] = {
            "id": folder_id,
            "name": (name.strip()[:80] or "未命名文件夹") if isinstance(name, str) else "未命名文件夹",
            "parentId": source.get("parentId") if isinstance(source.get("parentId"), str) else "",
            "documentIds": members,
            "order": source["order"] if isinstance(source.get("order"), list) else [f"document:{key}" for key in members],
        }
    folders = list(by_id.values())
    for folder in folders:
        if folder["parentId"] == folder["id"] or folder["parentId"] not in by_id:
            folder["parentId"] = ""
    checked: set[str] = set()
    for folder in folders:
        path: set[str] = set()
        current = folder
        while current is not None and current["id"] not in checked:
            if current["id"] in path:
                current["parentId"] = ""
                break
            path.add(current["id"])
            current = by_id.get(current["parentId"])
        checked.update(path)
    valid_by_parent: dict[str, dict[str, None]] = {"": {}}
    for folder in folders:
        valid_by_parent[folder["id"]] = dict.fromkeys(f"document:{key}" for key in folder["documentIds"])
    for folder in folders:
        valid_by_parent[folder["parentId"]][f"folder:{folder['id']}"] = None
    for document_id in document_ids:
        if document_id not in assigned:
            valid_by_parent[""][f"document:{document_id}"] = None

    def normalize_order(source: Any, valid: dict[str, None]) -> list[str]:
        order = []
        for key in source if isinstance(source, list) else []:
            if isinstance(key, str) and key in valid:
                del valid[key]
                order.append(key)
        return order + list(valid)

    order = normalize_order(value.get("order"), valid_by_parent[""])
    for folder in folders:
        folder["order"] = normalize_order(folder["order"], valid_by_parent[folder["id"]])
        folder["documentIds"] = [key[9:] for key in folder["order"] if key.startswith("document:")]
    # 根目录（文献库）的自定义显示名；空串表示用前端默认名。
    root_name = value.get("rootName")
    if not isinstance(root_name, str):
        root_name = ""
    return {"folders": folders, "order": order, "rootName": root_name.strip()[:80]}


def owned_shelf_document_ids(connection: sqlite3.Connection, user: dict[str, Any]) -> list[str]:
    return [row["id"] for row in connection.execute(
        "SELECT id FROM documents WHERE deleted_at IS NULL AND owner_id = ? "
        "ORDER BY sort_order ASC, updated_at DESC", (user["id"],),
    )]


def save_shelf(connection: sqlite3.Connection, user: dict[str, Any], value: dict[str, Any]) -> None:
    document_ids = owned_shelf_document_ids(connection, user)
    key = f"shelf.user-{user['id']}"
    normalized = json_dump(normalize_shelf(value, document_ids))
    existing = connection.execute("SELECT value FROM app_meta WHERE key = ?", (key,)).fetchone()
    if existing and existing["value"] == normalized:
        return
    connection.execute(
        "INSERT INTO app_meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        (key, normalized),
    )
    record_change(connection, "shelf", f"user-{user['id']}")


def build_snapshot(
    connection: sqlite3.Connection,
    user: dict[str, Any] | None = None,
    indexed_pages: bool = False,
) -> dict[str, Any]:
    if indexed_pages:
        documents = active_payloads(connection, "documents", user, include_pages=False, rehydrate_assets=False)
        pages_by_document = load_page_indexes(connection, [str(item.get("id") or "") for item in documents])
        for document in documents:
            document["pages"] = pages_by_document.get(str(document.get("id") or ""), [])
            document["__pagesLoaded"] = False
            rehydrate_document_assets(connection, document)
            document["pages"] = [
                {key: value for key, value in page.items() if key not in _PAGE_BULK_FIELDS}
                for page in document["pages"]
            ]
    else:
        documents = active_payloads(connection, "documents", user)
    return {
        "schemaVersion": SCHEMA_VERSION,
        "documents": documents,
        "conversations": active_payloads(connection, "conversations", user),
        "shelf": load_shelf(connection, user),
        "syncCursor": str(get_sync_version(connection)),
        "changeCursor": str(change_cursor(connection)),
    }


def conversation_share_turns(conversation: dict[str, Any], selected_ids: list[str]) -> list[dict[str, Any]]:
    selected = {str(value).strip() for value in selected_ids if str(value).strip()}
    turns = conversation.get("turns") if isinstance(conversation.get("turns"), list) else []
    result = []
    for turn in turns:
        if not isinstance(turn, dict) or str(turn.get("id") or "") not in selected:
            continue
        if turn.get("status") != "completed" or not isinstance(turn.get("result"), dict):
            continue
        result_payload = turn["result"].get("payload") if isinstance(turn["result"].get("payload"), dict) else {}
        mode = str(turn.get("mode") or turn["result"].get("mode") or "chat")
        if mode == "chat":
            content = {"type": "text", "text": str(result_payload.get("answer") or "")}
        elif mode == "search":
            content = {
                "type": "search",
                "items": [
                    {
                        "title": str(item.get("title") or "匹配结果"),
                        "meta": " · ".join(str(value) for value in [item.get("author"), item.get("year")] if value),
                        "text": str(item.get("quote") or item.get("snippet") or item.get("summary") or ""),
                    }
                    for item in result_payload.get("matches", [])
                    if isinstance(item, dict)
                ],
            }
        else:
            content = {
                "type": "chronicle",
                "items": [
                    {
                        "title": str(item.get("date") or item.get("year") or "史事"),
                        "text": str(item.get("summary") or item.get("event") or ""),
                    }
                    for item in result_payload.get("entries", [])
                    if isinstance(item, dict)
                ],
            }
        result.append({
            "id": str(turn["id"]),
            "mode": mode,
            "prompt": str(turn.get("prompt") or ""),
            "content": content,
        })
    return result


def require_owned_conversation(connection: sqlite3.Connection, conversation_id: str, user: dict[str, Any]) -> dict[str, Any]:
    row = connection.execute(
        "SELECT payload, owner_id FROM conversations WHERE id = ? AND owner_id = ? AND deleted_at IS NULL",
        (conversation_id, user["id"]),
    ).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="conversation not found")
    return {**json_load(row["payload"]), "ownerId": row["owner_id"]}


def require_owned_conversation_file(connection: sqlite3.Connection, attachment_id: str, user: dict[str, Any]) -> sqlite3.Row:
    row = connection.execute(
        "SELECT f.* FROM conversation_files AS f JOIN conversations AS c ON c.id = f.conversation_id "
        "WHERE f.id = ? AND f.deleted_at IS NULL AND c.deleted_at IS NULL AND c.owner_id = ?",
        (attachment_id, user["id"]),
    ).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="conversation attachment not found")
    return row


def get_conversation_for_share(connection: sqlite3.Connection, conversation_id: str) -> dict[str, Any]:
    row = connection.execute(
        "SELECT payload FROM conversations WHERE id = ? AND deleted_at IS NULL",
        (conversation_id,),
    ).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="conversation not found")
    return json_load(row["payload"])


def validate_share_selection(conversation: dict[str, Any], turn_ids: list[str]) -> list[str]:
    requested = {str(value).strip() for value in turn_ids if str(value).strip()}
    turns = conversation.get("turns") if isinstance(conversation.get("turns"), list) else []
    valid = [
        str(turn.get("id"))
        for turn in turns
        if isinstance(turn, dict) and str(turn.get("id") or "") in requested
        and turn.get("status") == "completed" and isinstance(turn.get("result"), dict)
    ]
    if not valid:
        raise HTTPException(status_code=400, detail="至少选择一轮已完成的对话")
    return valid

def get_schema_version(connection: sqlite3.Connection) -> int:
    row = connection.execute(
        "SELECT value FROM app_meta WHERE key = 'schema_version'"
    ).fetchone()
    if row is None:
        raise RuntimeError(f"Database schema_version is missing; only schema {SCHEMA_VERSION} is supported")
    return int(row["value"])


def count_storage_files() -> int:
    if not FILE_STORAGE_DIR.exists():
        return 0
    return sum(1 for path in FILE_STORAGE_DIR.rglob("*") if path.is_file())


def storage_integrity_report(connection: sqlite3.Connection) -> dict[str, Any]:
    quick_check = connection.execute("PRAGMA quick_check").fetchone()[0]
    foreign_key_rows = connection.execute("PRAGMA foreign_key_check").fetchall()
    document_rows = connection.execute(
        "SELECT id, storage_path, sha256, size_bytes FROM document_files WHERE deleted_at IS NULL"
    ).fetchall()
    conversation_rows = connection.execute(
        "SELECT id, storage_path, sha256, size_bytes FROM conversation_files WHERE deleted_at IS NULL"
    ).fetchall()
    rows = list(document_rows) + list(conversation_rows)
    missing: list[str] = []
    mismatched: list[str] = []

    for row in rows:
        path = FILE_STORAGE_DIR / row["storage_path"]
        if not path.exists():
            missing.append(row["id"])
            continue
        if path.stat().st_size != row["size_bytes"]:
            mismatched.append(row["id"])
            continue

        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        if digest != row["sha256"]:
            mismatched.append(row["id"])

    return {
        "quickCheck": quick_check,
        "foreignKeyIssues": len(foreign_key_rows),
        "fileRecords": len(rows),
        "storedFiles": count_storage_files(),
        "missingFiles": missing,
        "mismatchedFiles": mismatched,
        "ok": quick_check == "ok" and not foreign_key_rows and not missing and not mismatched,
    }


@app.get("/health")
def health() -> dict[str, Any]:
    with database() as connection:
        document_count = connection.execute(
            "SELECT COUNT(*) AS count FROM documents WHERE deleted_at IS NULL"
        ).fetchone()["count"]
        page_count = connection.execute(
            "SELECT COUNT(*) AS count FROM document_pages WHERE deleted_at IS NULL"
        ).fetchone()["count"]
        file_count = connection.execute(
            "SELECT COUNT(*) AS count FROM document_files WHERE deleted_at IS NULL"
        ).fetchone()["count"]
        conversation_file_count = connection.execute(
            "SELECT COUNT(*) AS count FROM conversation_files WHERE deleted_at IS NULL"
        ).fetchone()["count"]
        schema_version = get_schema_version(connection)
    return {
        "status": "ok",
        "database": str(DB_PATH),
        "storage": str(STORAGE_DIR),
        "files": str(FILE_STORAGE_DIR),
        "schemaVersion": schema_version,
        "documents": document_count,
        "pages": page_count,
        "documentFiles": file_count,
        "conversationFiles": conversation_file_count,
        "fileRecords": file_count + conversation_file_count,
    }


@app.get("/api/storage/check")
def check_storage() -> dict[str, Any]:
    with database() as connection:
        return storage_integrity_report(connection)


@app.post("/api/storage/vacuum")
def vacuum_storage() -> dict[str, Any]:
    try:
        with database() as connection:
            before = DB_PATH.stat().st_size if DB_PATH.exists() else 0
            connection.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            connection.execute("VACUUM")
            connection.execute("PRAGMA optimize")
            after = DB_PATH.stat().st_size if DB_PATH.exists() else 0
        return {"status": "ok", "database": str(DB_PATH), "beforeBytes": before, "afterBytes": after}
    except sqlite3.Error as exc:
        raise HTTPException(status_code=500, detail=f"数据库压缩失败：{exc}") from exc


@app.post("/api/variant")
def convert_variant(payload: VariantConvertPayload) -> dict[str, Any]:
    """按变体批量转换文本（简/繁），供前端“全局简繁体”切换使用。"""
    variant = variant_service.normalize_variant(payload.variant)
    return {
        "variant": variant,
        "texts": variant_service.convert_many(payload.texts, variant),
    }


class ProcessingSubmission(BaseModel):
    mode: Literal["serial", "parallel", "chunked"] = processing_scheduler.DEFAULT_PROCESSING_MODE
    chunkSize: int | None = None


def enqueue_document(connection, document_id: str, mode: str | None = None, chunk_size: int | None = None):
    existing = connection.execute("SELECT * FROM processing_jobs WHERE document_id=?", (document_id,)).fetchone()
    row = connection.execute("SELECT payload FROM documents WHERE id=? AND deleted_at IS NULL", (document_id,)).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="文献不存在")
    document = json_load(row["payload"])
    if existing:
        return document
    source = connection.execute("SELECT * FROM document_files WHERE document_id=? AND role='source' AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 1", (document_id,)).fetchone()
    if not source:
        raise HTTPException(status_code=409, detail="原件尚未归档")
    selected = mode or document.get("processingMode") or processing_scheduler.DEFAULT_PROCESSING_MODE
    if selected not in processing_scheduler.PROCESSING_MODES:
        raise HTTPException(status_code=422, detail="处理方式必须是串行、并行或大串小并")
    # 块大小是登记参数，1..CHUNK_SIZE_MAX；只对分块链路有意义，但一并保存方便重试时复用。
    size = processing_scheduler.normalize_chunk_size(
        chunk_size if chunk_size is not None else document.get("processingChunkSize"))
    source_path = (FILE_STORAGE_DIR / source["storage_path"]).resolve()
    if not source_path.is_relative_to(FILE_STORAGE_DIR) or not source_path.is_file():
        raise HTTPException(status_code=409, detail="归档原件不存在或路径无效")
    stamp = now_iso()
    result = connection.execute("""INSERT INTO processing_jobs(document_id,mode,chunk_size,source_path,checkpoint,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?)""", (document_id, selected, size, source["storage_path"], json_dump({"registrationStep": "metadata_candidate"}), stamp, stamp))
    document["processingMode"] = selected
    document["processingChunkSize"] = size
    document["registration"] = {"status": "running", "stage": "metadata", "metadata": "pending", "error": "", "completedAt": ""}
    apply_asset_to_document(document, public_asset(source))
    document["processingTask"] = {**(document.get("processingTask") or {}), "backendManaged": True,
        "remoteTaskId": f"document-{result.lastrowid}", "status": "登记中", "mode": selected, "chunkSize": size,
        "queueSequence": result.lastrowid, "revision": 1, "metadataSnapshot": processing_scheduler.metadata(document), "activeStages": {}, "submittedAt": stamp, "finishedAt": "", "message": "原件已归档，后端准备登记",
        "totalPages": 0, "completedPages": 0, "finalizedPages": 0,
        "stageProgress": {stage: {"done": 0, "total": 0} for stage in processing_scheduler.PROCESSING_STAGES},
        "failedPages": []}
    document.update(status="登记中", updatedAt=stamp)
    connection.execute("UPDATE documents SET payload=?,updated_at=?,version=version+1 WHERE id=?", (document_payload(document), stamp, document_id))
    record_change(connection, "document", document_id, timestamp=stamp)
    return document


def require_owned_document(connection, document_id: str, user):
    row = connection.execute("SELECT owner_id FROM documents WHERE id=? AND deleted_at IS NULL", (document_id,)).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="文献不存在")
    if row["owner_id"] != user["id"]:
        raise HTTPException(status_code=403, detail="只有文献所有者可以修改文献")


def public_processing_document(
    connection: sqlite3.Connection,
    document_id: str,
    user: dict[str, Any],
    include_pages: bool = True,
) -> dict[str, Any]:
    # 使用与初始化流程相同的可见性和资产投影；只取这一篇，不遍历整个文献库。
    return next(
        doc for doc in active_payloads(connection, "documents", user, entity_ids=[document_id],
                                       include_pages=include_pages)
        if doc["id"] == document_id
    )


class DownloadProgress:
    """下载副本的进度：复制文件 → 复制阅览器索引 → 写入文献库，按已完成单元数换算百分比。"""

    def __init__(self, key: str) -> None:
        self.key = (key or "").strip()
        self.total = 0
        self.done = 0

    def start(self, total: int) -> None:
        if not self.key:
            return
        self.total = max(1, int(total))
        set_progress(self.key, 1, status="running", stage="copy")

    def advance(self, stage: str = "copy") -> None:
        if not self.key:
            return
        self.done += 1
        set_progress(self.key, min(99, max(1, round(self.done * 100 / self.total))),
                     status="running", stage=stage)

    def finish(self) -> None:
        if self.key:
            set_progress(self.key, 100, status="done", stage="done")

    def fail(self) -> None:
        if self.key:
            set_progress(self.key, 0, status="failed", stage="failed")


def copy_document_assets(connection, source_id, document, page_ids, timestamp, copied_paths, on_file=None):
    rows = connection.execute(
        "SELECT * FROM document_files WHERE document_id=? AND deleted_at IS NULL", (source_id,),
    ).fetchall()
    for row in rows:
        old_page_id = row["page_id"] or ""
        if old_page_id and old_page_id not in page_ids:
            continue
        page_id = page_ids.get(old_page_id, "")
        source_path = (FILE_STORAGE_DIR / row["storage_path"]).resolve()
        if not source_path.is_relative_to(FILE_STORAGE_DIR.resolve()) or not source_path.is_file():
            raise HTTPException(status_code=409, detail="文献文件缺失，暂时无法下载")
        storage_path = relative_storage_path(document["id"], row["role"], row["sha256"],
                                             row["mime_type"], row["original_name"], page_id)
        target = FILE_STORAGE_DIR / storage_path
        target.parent.mkdir(parents=True, exist_ok=True)
        copied_paths.append(target)
        shutil.copyfile(source_path, target)
        asset = upsert_file_record(connection, document_id=document["id"], page_id=page_id,
            role=row["role"], timestamp=timestamp, asset={
                "storagePath": storage_path.as_posix(), "sha256": row["sha256"],
                "size": row["size_bytes"], "mimeType": row["mime_type"], "fileName": row["original_name"],
            })
        apply_asset_to_document(document, asset)
        if on_file:
            on_file()


def seed_completed_processing_job(connection: sqlite3.Connection, document: dict[str, Any],
                                  timestamp: str) -> bool:
    """给下载副本补一条已完成的后端任务记录。

    副本的页都处理完了，但没有 `processing_jobs` 行；补上之后「修改」才能把新页
    续传进这本文献（`revise_document` 以任务为单位重排页码并只处理新页）。
    四阶段没有全部终结、或缺原件时不留记录，避免续传与页状态不一致。
    """
    stages = processing_scheduler.PROCESSING_STAGES
    pages = [page for page in document.get("pages") or [] if int(page.get("pageNumber") or 0) > 0]
    total = max((int(page["pageNumber"]) for page in pages), default=0)
    if not total:
        return False
    for page in pages:
        status = page.get("stageStatus") or {}
        for stage in stages:
            if not (page.get(f"{stage}Done") or status.get(stage) in {"done", "failed", "skipped"}):
                return False
    source = connection.execute(
        "SELECT storage_path FROM document_files WHERE document_id=? AND role='source' "
        "AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 1", (document["id"],)).fetchone()
    if not source or not source["storage_path"]:
        return False
    mode = str(document.get("processingMode") or "")
    if mode not in processing_scheduler.PROCESSING_MODES:
        mode = "serial"
    chunk_size = processing_scheduler.normalize_chunk_size(document.get("processingChunkSize"))
    checkpoint = {"totalPages": total, "stageNext": {stage: total + 1 for stage in stages},
                  "omittedPages": [], "renderedPage": total,
                  "attempts": {}, "retries": {}, "waiting": {}, "errors": {}}
    connection.execute(
        "INSERT INTO processing_jobs(document_id,mode,chunk_size,phase,status,source_path,"
        "checkpoint,retry_at,created_at,updated_at) "
        "VALUES(?,?,?,'body','completed',?,?,0,?,?) ON CONFLICT(document_id) DO NOTHING",
        (document["id"], mode, chunk_size, str(source["storage_path"]),
         json_dump(checkpoint), timestamp, timestamp))
    progress = processing_scheduler.Scheduler._stage_progress(document, checkpoint, total)
    document["processingMode"] = mode
    document["processingChunkSize"] = chunk_size
    document["processingTask"] = {
        "backendManaged": True, "mode": mode, "chunkSize": chunk_size, "totalPages": total,
        "completedPages": progress["ocr"]["done"], "finalizedPages": progress["proofreading"]["done"],
        "stageProgress": progress,
        "failedPages": [{"pageNumber": int(page["pageNumber"]), "stage": page.get("failureStage"),
                         "message": page.get("failureMessage", "")}
                        for page in pages if page.get("failureStage")],
        "status": "已完成", "message": "正文处理及结果保存完成", "finishedAt": timestamp,
        "activeStages": {}, "pausedForRegistration": False, "currentPage": 0,
        "currentPageStage": "已完成", "currentPageProgress": 100, "revision": 1,
        "metadataSnapshot": processing_scheduler.metadata(document),
    }
    return True


def copy_creator(document: dict[str, Any], owner_username: str) -> dict[str, Any]:
    """下载副本的原作者：源文献的最后一手修改者，其次创建者，再次所有者。

    C 下载 B 修改过的 A 的文献时，这一份署 B；否则二手副本会把署名倒退回最早的提供者。
    """
    provenance = document.get("provenance") or {}
    modifier = provenance.get("modifier")
    if isinstance(modifier, dict) and str(modifier.get("username") or "").strip():
        return {"username": str(modifier["username"])}
    creator = provenance.get("creator")
    if isinstance(creator, dict) and str(creator.get("username") or "").strip():
        return {"username": str(creator["username"])}
    return {"username": owner_username or "创建者信息不可用"}


@app.post("/api/documents/{document_id}/download")
def download_public_document(document_id: str, progressKey: str = "") -> dict[str, Any]:
    user = current_user()
    copied_paths: list[Path] = []
    progress = DownloadProgress(progressKey)
    try:
        with database() as connection, connection:
            connection.execute("BEGIN IMMEDIATE")
            row = connection.execute(
                "SELECT documents.*, users.username AS owner_username FROM documents "
                "LEFT JOIN users ON users.id=documents.owner_id "
                "WHERE documents.id=? AND documents.deleted_at IS NULL "
                "AND (documents.visibility='public' OR documents.owner_id=?)", (document_id, user["id"]),
            ).fetchone()
            if not row:
                raise HTTPException(status_code=404, detail="公开文献不存在或已取消公开")
            if row["owner_id"] == user["id"]:
                raise HTTPException(status_code=409, detail="这篇文献已属于你的文献库")
            document = attach_document_pages(connection, json_load(row["payload"]))
            creator = copy_creator(document, row["owner_username"])
            timestamp = now_iso()
            document.update(id=f"doc-{secrets.token_hex(16)}", visibility="private",
                            createdAt=timestamp, updatedAt=timestamp, processingTask=None, registration=None)
            for field in ("ownerId", "canEdit", "creator", "modifier", "provenance"):
                document.pop(field, None)
            page_ids = {}
            for page in document.get("pages") or []:
                old_id = page["id"]
                page["id"] = f"page-{secrets.token_hex(16)}"
                page_ids[old_id] = page["id"]
            # 文件记录与页面标识独立于公开源文件。
            files_total = connection.execute(
                "SELECT count(*) FROM document_files WHERE document_id=? AND deleted_at IS NULL",
                (document_id,)).fetchone()[0]
            progress.start(files_total + len(document.get("pages") or []) + 1)
            copy_document_assets(connection, document_id, document, page_ids, timestamp, copied_paths,
                                 on_file=progress.advance)
            document["status"] = "已整理" if document.get("pages") and all(
                page.get("punctuatedText") for page in document["pages"]) else "待整理"
            upsert_documents(connection, [document], timestamp, user)
            stored = connection.execute("SELECT payload FROM documents WHERE id=?", (document["id"],)).fetchone()
            payload = attach_document_pages(connection, json_load(stored["payload"]))
            old_page_ids = {new_id: old_id for old_id, new_id in page_ids.items()}
            copied_source_pdf = document_source_pdf(connection, document["id"])
            for page in payload.get("pages") or []:
                reader_index.copy_reader_index(connection, document_id, old_page_ids[page["id"]],
                                               document["id"], page, timestamp,
                                               source_pdf=copied_source_pdf)
                progress.advance("index")
            upsert_document_pages(connection, document["id"], payload.get("pages") or [], timestamp)
            # 副本是成品快照：补一条已完成任务记录，之后「修改」才能把新页续传进来。
            if seed_completed_processing_job(connection, payload, timestamp):
                payload["status"] = "已完成"
            payload["provenance"] = {"creator": creator, "modifier": {"username": user["username"]},
                                     "sourceDocumentId": document_id}
            connection.execute("UPDATE documents SET payload=? WHERE id=?", (document_payload(payload), document["id"]))
            # 副本的语义重建插队：先把索引任务建好并提权，提交后再叫醒索引 worker。
            if semantic_enabled():
                model_row = connection.execute(
                    "SELECT fingerprint FROM semantic_models ORDER BY created_at DESC LIMIT 1").fetchone()
                if model_row:
                    retrieval.enqueue_document(connection, document["id"], model_row["fingerprint"])
            cursor = bump_sync_version(connection)
            result = public_processing_document(connection, document["id"], user)
            progress.advance("save")
        progress.finish()
        if _semantic_worker:
            _semantic_worker.wake()
        return {"document": result, "syncCursor": str(cursor)}
    except Exception:
        progress.fail()
        for path in copied_paths:
            path.unlink(missing_ok=True)
        raise


@app.get("/api/documents/download-progress/{key}")
def download_progress(key: str) -> dict[str, Any]:
    """公开文献下载副本的实时进度，供预览窗口按钮显示。"""
    return {"key": key, **read_progress(key)}


# 下载副本的同步阶段（复制文件、重建阅览器索引、建立语义分块）在下载请求返回时就已完成，
# 因此整体进度从这个百分比起步，其余留给后台重建。
PREPARATION_SYNC_PERCENT = 25


def preparation_percent(ready: int, total: int) -> int:
    if total <= 0:
        return PREPARATION_SYNC_PERCENT
    scaled = PREPARATION_SYNC_PERCENT + round((100 - PREPARATION_SYNC_PERCENT) * ready / total)
    # 全部完成的任务不汇报；仍报 100 只会让卡片在收尾时闪一下。
    return min(99, scaled)


def document_preparation_state(connection, document_id: str, fingerprint: str) -> dict[str, Any] | None:
    """下载副本的后台重建进度；已完成或没有可索引内容时返回 None。"""
    with_sources = connection.execute(
        "SELECT count(DISTINCT s.page_id) FROM semantic_sources s JOIN document_pages p ON p.id=s.page_id "
        "WHERE s.document_id=? AND p.deleted_at IS NULL", (document_id,)).fetchone()[0]
    counts = {row["status"]: row["total"] for row in connection.execute(
        "SELECT j.status, count(*) AS total FROM document_pages p JOIN semantic_jobs j ON j.page_id=p.id "
        "WHERE p.document_id=? AND p.deleted_at IS NULL AND j.model_fingerprint=? GROUP BY j.status",
        (document_id, fingerprint))}
    total = sum(counts.values())
    ready = counts.get("ready", 0)
    if total and ready == total:
        return None
    if not total and not with_sources:
        return None
    if counts.get("running"):
        stage = "running"
    elif counts.get("pending"):
        # 逐页领取任务，队列里必然还有 pending；已有完成页就说明在跑，不能一直报排队。
        stage = "running" if ready else "queued"
    elif counts.get("waiting"):
        stage = "waiting"
    elif counts.get("failed"):
        stage = "failed"
    else:
        stage = "queued"
    return {"documentId": document_id, "stage": stage, "ready": ready, "total": total,
            "percent": preparation_percent(ready, total),
            "message": f"{counts['failed']} 页" if counts.get("failed") else ""}


@app.get("/api/documents/preparation")
def document_preparation() -> dict[str, Any]:
    """汇报「下载来的文献」下载后的后台重建进度，供卡片显示。

    只处理 provenance.sourceDocumentId 存在的文献（即公开文献下载生成的副本），
    上传/新登记的文献有自己的上传与登记进度，不走这里。
    """
    user = current_user()
    if not semantic_enabled():
        return {"items": []}
    items: list[dict[str, Any]] = []
    with database() as connection:
        row = connection.execute(
            "SELECT fingerprint FROM semantic_models ORDER BY created_at DESC LIMIT 1").fetchone()
        if not row:
            # 嵌入模型从未跑起来，队列里不会有任务；此时报进度只会永远停在排队中。
            return {"items": []}
        fingerprint = row["fingerprint"]
        # 只有公开文献下载副本才需要汇报进度；直接在文献元数据里筛 provenance，
        # 避免为了判断几篇副本去扫描全用户几十万条语义任务/源表。
        downloaded = [r["id"] for r in connection.execute(
            "SELECT id FROM documents WHERE owner_id=? AND deleted_at IS NULL "
            "AND json_extract(payload, '$.provenance.sourceDocumentId') IS NOT NULL "
            "AND json_extract(payload, '$.provenance.sourceDocumentId') <> ''",
            (user["id"],))]
        for document_id in downloaded:
            state = document_preparation_state(connection, document_id, fingerprint)
            if state:
                items.append(state)
    return {"items": items}


@app.post("/api/documents/{document_id}/processing")
def submit_document_processing(document_id: str, payload: ProcessingSubmission):
    user = current_user()
    with database() as connection, connection:
        connection.execute("BEGIN IMMEDIATE")
        require_owned_document(connection, document_id, user)
        enqueue_document(connection, document_id, payload.mode, payload.chunkSize)
        bump_sync_version(connection)
        return {"document": public_processing_document(connection, document_id, user)}


def page_status_after_clearing_failure(page: dict[str, Any]) -> str:
    """去掉失败标记后的页状态：按已有内容写处理到哪一步。"""
    if str(page.get("punctuatedText") or "").strip():
        return "已生成整理稿"
    if str(page.get("punctuationDraftText") or "").strip():
        return "已完成标点"
    if str(page.get("normalizedText") or "").strip():
        return "已完成简繁转换"
    if str(page.get("ocrText") or "").strip():
        return "已识别"
    return "待整理"


def reset_page_for_reprocess(page: dict[str, Any]) -> None:
    """重新处理前重置一页：复用已存稿，只重跑其后的阶段。

    有简体稿直接从标点开始，没有则退回简繁，连 OCR 稿都没有才退回 OCR。
    旧文本保留到新结果写回，页面不会先被清空。
    """
    stages = processing_scheduler.PROCESSING_STAGES
    if not str(page.get("normalizedText") or "").strip():
        start = 1 if str(page.get("ocrText") or "").strip() else 0
    else:
        start = 2
    status = page.setdefault("stageStatus", {})
    for stage in stages[:start]:
        page[f"{stage}Done"] = True
        status[stage] = "done"
    for stage in stages[start:]:
        page[f"{stage}Done"] = False
        status.pop(stage, None)
    page.pop("failureStage", None)
    page.pop("failureMessage", None)
    # 人工保存过的整理文本也参与重跑：显式清除标记，否则自动结果会被原样保留。
    page["manualText"] = False
    page.pop("manualTextAt", None)
    page["status"] = page_status_after_clearing_failure(page)


@app.delete("/api/documents/{document_id}/processing/failed-pages/{page_number}")
def clear_failed_processing_page(document_id: str, page_number: int):
    """清除一页的失败标记：页、页序与已保存的正文都不动。"""
    user = current_user()
    with database() as connection, connection:
        connection.execute("BEGIN IMMEDIATE")
        require_owned_document(connection, document_id, user)
        row = connection.execute("SELECT * FROM processing_jobs WHERE document_id=?", (document_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=409, detail="文献没有后端任务")
        document = attach_document_pages(connection, json_load(connection.execute("SELECT payload FROM documents WHERE id=?", (document_id,)).fetchone()["payload"]))
        page = next((p for p in document.get("pages", []) if p.get("pageNumber") == page_number), None)
        if not page or not page.get("failureStage"):
            raise HTTPException(status_code=409, detail="这一页没有失败标记")
        stage = page.pop("failureStage")
        page.pop("failureMessage", None)
        # 该阶段按「跳过」终结：调度器不会自动重跑，已有正文不会被覆盖。
        page.setdefault("stageStatus", {})[stage] = "skipped"
        page["status"] = page_status_after_clearing_failure(page)
        task = document["processingTask"]
        task["failedPages"] = [p for p in task.get("failedPages", []) if p["pageNumber"] != page_number]
        if not task["failedPages"] and task.get("status") == "已完成":
            task["message"] = "正文处理及结果保存完成"
        checkpoint = json_load(row["checkpoint"])
        # 只清这一页这一阶段的失败记录；页内容与省略页列表都不动。
        key_prefixes = {stage, "render"} if stage == "ocr" else {stage}
        for bucket in ("errors", "attempts", "retries", "waiting"):
            records = checkpoint.get(bucket) or {}
            for key in [key for key in records
                        if key.rsplit(":", 1)[-1] == str(page_number) and key.rsplit(":", 1)[0] in key_prefixes]:
                records.pop(key, None)
        processing_scheduler.save_job_state(sys.modules[__name__], connection, dict(row), document, checkpoint,
                                            page_ids=[page["id"]])
        return {"document": public_processing_document(connection, document_id, user)}


@app.delete("/api/documents/{document_id}/processing")
def cancel_document_processing(document_id: str):
    user = current_user()
    with database() as connection, connection:
        connection.execute("BEGIN IMMEDIATE")
        row = connection.execute("SELECT owner_id,payload,deleted_at FROM documents WHERE id=?", (document_id,)).fetchone()
        if not row:
            return {"status": "ok"}
        if row["owner_id"] != user["id"]:
            raise HTTPException(status_code=403, detail="只有文献所有者可以停止文献任务")
        connection.execute("UPDATE processing_jobs SET status='cancelled',updated_at=? WHERE document_id=?", (now_iso(), document_id))
        if row["deleted_at"] is None:
            doc = json_load(row["payload"])
            task = doc.get("processingTask") or {}
            task.update(status="已取消", activeStages={}, finishedAt=now_iso(), revision=int(task.get("revision") or 0) + 1)
            doc.update(status="已取消", processingTask=task)
            connection.execute("UPDATE documents SET payload=?,updated_at=?,version=version+1 WHERE id=?", (document_payload(doc), now_iso(), document_id))
            record_change(connection, "document", document_id, timestamp=now_iso())
            bump_sync_version(connection)
        return {"status": "ok"}


@app.get("/api/documents/{document_id}/processing")
def document_processing_status(document_id: str, request: Request):
    user = current_user()
    with database() as connection:
        row = connection.execute("SELECT owner_id,visibility FROM documents WHERE id=? AND deleted_at IS NULL", (document_id,)).fetchone()
        if not row or (row["owner_id"] != user["id"] and row["visibility"] != "public"):
            raise HTTPException(status_code=404, detail="文献不存在")
        index_only = pages_index_requested(request)
        document = public_processing_document(connection, document_id, user, include_pages=not index_only)
        if index_only:
            # 进度轮询只回任务状态：页状态与正文走 /api/changes 增量。
            document["pages"] = []
            document["__pagesLoaded"] = False
    # 单页阶段进度只存在调度器内存里：读取时叠加到任务快照，避免为了刷进度频繁重写 payload。
    task = document.get("processingTask")
    if isinstance(task, dict) and _scheduler_worker is not None:
        stage_pages = _scheduler_worker.progress_snapshot(document_id)
        if stage_pages:
            task["stagePages"] = stage_pages
        registration = _scheduler_worker.registration_snapshot(document_id)
        if registration:
            task["registrationProgress"] = registration
    return {"document": document}


@app.post("/api/documents/{document_id}/processing/retry")
def retry_document_processing(document_id: str):
    user = current_user()
    with database() as connection, connection:
        connection.execute("BEGIN IMMEDIATE")
        require_owned_document(connection, document_id, user)
        row = connection.execute("SELECT * FROM processing_jobs WHERE document_id=?", (document_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=409, detail="原件尚未提交后端调度")
        if row["status"] == "failed":
            cp = json_load(row["checkpoint"])
            cp.update(attempts={}, retries={}, waiting={}, errors={})
            stamp = now_iso()
            connection.execute("UPDATE processing_jobs SET status='queued',retry_at=0,checkpoint=?,updated_at=? WHERE document_id=?", (json_dump(cp), stamp, document_id))
            document = json_load(connection.execute("SELECT payload FROM documents WHERE id=?", (document_id,)).fetchone()["payload"])
            document["processingTask"].update(status="登记中" if row["phase"] == "registration" else "排队中", finishedAt="", message="已申请重试失败阶段")
            if row["phase"] == "registration":
                document["registration"].update(status="running", error="")
            document.update(status=document["processingTask"]["status"], updatedAt=stamp)
            connection.execute("UPDATE documents SET payload=?,updated_at=?,version=version+1 WHERE id=?", (document_payload(document), stamp, document_id))
            record_change(connection, "document", document_id, timestamp=stamp)
            bump_sync_version(connection)
        return {"document": public_processing_document(connection, document_id, user)}


@app.post("/api/documents/{document_id}/processing/reprocess")
def reprocess_document(document_id: str):
    """复用已存的简体稿，重跑标点与校对；元数据与页结构不动。"""
    user = current_user()
    with database() as connection:
        require_owned_document(connection, document_id, user)
        job_row = connection.execute("SELECT * FROM processing_jobs WHERE document_id=?", (document_id,)).fetchone()
    if not job_row:
        raise HTTPException(status_code=409, detail="文献没有后端任务，无法重新处理")
    if job_row["phase"] != "body":
        raise HTTPException(status_code=409, detail="文献尚未完成登记，无法重新处理")
    if job_row["status"] == "queued":
        raise HTTPException(status_code=409, detail="文献仍在排队，轮到后会按最新逻辑处理，无需重新处理")
    worker = _scheduler_worker
    held = False
    try:
        # 处理中点击时先等在飞的页落库，否则旧结果会在重置后写回。
        if worker is not None and job_row["status"] in {"running", "waiting"}:
            if not worker.hold_document(document_id):
                raise HTTPException(status_code=409, detail="文献正在处理当前页，请稍后再试")
            held = True
        with database() as connection, connection:
            connection.execute("BEGIN IMMEDIATE")
            require_owned_document(connection, document_id, user)
            job_row = connection.execute("SELECT * FROM processing_jobs WHERE document_id=?", (document_id,)).fetchone()
            if not job_row or job_row["phase"] != "body":
                raise HTTPException(status_code=409, detail="文献任务状态已变化，请重试")
            if job_row["status"] == "queued":
                raise HTTPException(status_code=409, detail="文献仍在排队，轮到后会按最新逻辑处理，无需重新处理")
            document = attach_document_pages(connection, json_load(
                connection.execute("SELECT payload FROM documents WHERE id=?", (document_id,)).fetchone()["payload"]))
            pages = [page for page in document.get("pages") or [] if int(page.get("pageNumber") or 0) > 0]
            total = max((int(page["pageNumber"]) for page in pages), default=0)
            if not total:
                raise HTTPException(status_code=409, detail="文献还没有可复用的页面，无法重新处理")
            stamp = now_iso()
            for page in pages:
                reset_page_for_reprocess(page)
            checkpoint = json_load(job_row["checkpoint"])
            checkpoint["totalPages"] = total
            for key in ("attempts", "retries", "waiting", "errors", "stageErrors"):
                checkpoint[key] = {}
            job = dict(job_row)
            job.update(phase="body", status="queued", retry_at=0)
            mode = job["mode"]
            chunk_size = processing_scheduler.normalize_chunk_size(job["chunk_size"])
            task = document.setdefault("processingTask", {})
            progress = processing_scheduler.Scheduler._stage_progress(document, checkpoint, total)
            task.update(
                mode=mode, chunkSize=chunk_size, totalPages=total,
                completedPages=progress["ocr"]["done"], finalizedPages=progress["proofreading"]["done"],
                stageProgress=progress, failedPages=[],
                status="排队中", message="已开始重新处理",
                finishedAt="", activeStages={}, pausedForRegistration=False,
                currentPage=0, currentPageStage="", currentPageProgress=0,
                revision=int(task.get("revision") or 0) + 1,
                metadataSnapshot=processing_scheduler.metadata(document),
            )
            document.update(processingMode=mode, processingChunkSize=chunk_size, status="排队中", updatedAt=stamp)
            processing_scheduler.save_job_state(sys.modules[__name__], connection, job, document, checkpoint,
                                                preserve_manual=False)
            return {"document": public_processing_document(connection, document_id, user)}
    finally:
        if held:
            worker.release_document(document_id)


class DocumentRevision(BaseModel):
    uploadIds: list[str] = Field(default_factory=list)
    existingIndex: int = 0
    title: str | None = None
    author: str | None = None
    publisher: str | None = None
    year: str | None = None
    tags: str | None = None
    processingMode: str | None = None
    processingChunkSize: int | None = None


REVISION_METADATA_FIELDS = ("title", "author", "publisher", "year", "tags")


def _apply_revision_metadata(document: dict[str, Any], payload: DocumentRevision) -> None:
    for field in REVISION_METADATA_FIELDS:
        value = getattr(payload, field)
        if value is not None:
            document[field] = str(value).strip()


def _revision_page_needs_reproofreading(page: dict[str, Any]) -> bool:
    if page.get("proofreadingDone"):
        return True
    return (page.get("stageStatus") or {}).get("proofreading") == "failed" or page.get("failureStage") == "proofreading"


@app.post("/api/documents/{document_id}/revise")
def revise_document(document_id: str, payload: DocumentRevision):
    """把新上传的文件合并到现有原件的最前/最后，或只更新元数据与处理方式。"""
    user = current_user()
    if len(set(payload.uploadIds)) != len(payload.uploadIds):
        raise HTTPException(status_code=422, detail="文件列表包含重复的上传编号")
    if not 0 <= payload.existingIndex <= len(payload.uploadIds):
        raise HTTPException(status_code=422, detail="文献位置无效")
    if payload.processingMode is not None and payload.processingMode not in processing_scheduler.PROCESSING_MODES:
        raise HTTPException(status_code=422, detail="处理方式必须是串行、并行或大串小并")
    with database() as connection:
        require_owned_document(connection, document_id, user)
        upload_rows = uploads.ready_uploads(connection, payload.uploadIds, user)
        source_row = connection.execute(
            "SELECT * FROM document_files WHERE document_id=? AND role='source' AND deleted_at IS NULL "
            "ORDER BY updated_at DESC LIMIT 1", (document_id,)).fetchone()
    if not source_row:
        raise HTTPException(status_code=409, detail="原件缺失，暂时无法修改")
    source_path = (FILE_STORAGE_DIR / source_row["storage_path"]).resolve()
    if not source_path.is_relative_to(FILE_STORAGE_DIR.resolve()) or not source_path.is_file():
        raise HTTPException(status_code=409, detail="原件缺失，暂时无法修改")

    worker = _scheduler_worker
    held = False
    merged_path = None
    try:
        if upload_rows:
            # 正在执行的页结果会写回旧页码；先暂停该文献并等所有在飞阶段落库。
            if worker is not None:
                if not worker.hold_document(document_id):
                    raise HTTPException(status_code=409, detail="文献正在处理当前页，请稍后再试")
                held = True
            merged_path = uploads.upload_root() / f"revise-{secrets.token_hex(16)}.part"
            existing_segment = (source_path, source_row["original_name"] or "原件")
            segments = []
            for index, row in enumerate(upload_rows):
                if index == payload.existingIndex:
                    segments.append(existing_segment)
                segments.append((uploads.upload_root() / row["path"], row["file_name"]))
            if payload.existingIndex == len(upload_rows):
                segments.append(existing_segment)
            counts = uploads.merge_paths(segments, merged_path)
            before_pages = sum(counts[:payload.existingIndex])
            total_pages = sum(counts)
            existing_pages = counts[payload.existingIndex]

        with database() as connection, connection:
            connection.execute("BEGIN IMMEDIATE")
            require_owned_document(connection, document_id, user)
            job_row = connection.execute("SELECT * FROM processing_jobs WHERE document_id=?", (document_id,)).fetchone()
            if not job_row:
                raise HTTPException(status_code=409, detail="文献没有后端任务，暂时无法修改")
            if merged_path and job_row["phase"] == "registration":
                raise HTTPException(status_code=409, detail="文献尚未完成登记准备，请稍后再试")
            document = attach_document_pages(connection, json_load(
                connection.execute("SELECT payload FROM documents WHERE id=?", (document_id,)).fetchone()["payload"]))
            checkpoint = json_load(job_row["checkpoint"])
            task = document.setdefault("processingTask", {})
            stamp = now_iso()
            mode = payload.processingMode or job_row["mode"]
            chunk_size = processing_scheduler.normalize_chunk_size(
                payload.processingChunkSize if payload.processingChunkSize is not None else job_row["chunk_size"])
            _apply_revision_metadata(document, payload)
            document.update(processingMode=mode, processingChunkSize=chunk_size, updatedAt=stamp)
            job = dict(job_row)
            job.update(mode=mode, chunk_size=chunk_size)

            if merged_path:
                old_total = int(checkpoint.get("totalPages") or task.get("totalPages") or 0)
                pages = document.get("pages") or []
                # 还没拆出页（排队/准备中）的文献没有页数记录，以合并结果为准；
                # 已经开始处理时必须与已有记录一致，否则重排页码会错位。
                if (old_total and old_total != existing_pages) or (not old_total and pages):
                    raise HTTPException(status_code=409, detail="原件页数与处理记录不一致，暂时无法续传")
                digest = hashlib.sha256()
                size = 0
                with merged_path.open("rb") as stream:
                    while chunk := stream.read(1024 * 1024):
                        digest.update(chunk)
                        size += len(chunk)
                digest_hex = digest.hexdigest()
                base_name = document.get("fileName") or source_row["original_name"] or document_id
                stem = Path(base_name).stem
                for suffix in ("_合并", "-合并"):
                    if stem.endswith(suffix):
                        stem = stem[: -len(suffix)]
                name = f"{stem}_合并.pdf"
                relative = relative_storage_path(document_id, "source", digest_hex, "application/pdf", name)
                target = FILE_STORAGE_DIR / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(merged_path, target)
                asset = upsert_file_record(connection, document_id=document_id, role="source", timestamp=stamp, asset={
                    "storagePath": relative.as_posix(), "sha256": digest_hex, "size": size,
                    "mimeType": "application/pdf", "fileName": name})
                apply_asset_to_document(document, asset)

                for page in pages:
                    page["pageNumber"] = int(page.get("pageNumber") or 0) + before_pages
                if before_pages:
                    # 阅读进度按页 id 定位，页码跟着同一次重排一起后移。
                    connection.execute("UPDATE reading_progress SET page_number = page_number + ? WHERE document_id = ?",
                                       (before_pages, document_id))
                checkpoint["omittedPages"] = [int(number) + before_pages for number in checkpoint.get("omittedPages") or []]
                for key in ("attempts", "retries", "waiting", "errors"):
                    checkpoint[key] = {}
                checkpoint["totalPages"] = total_pages
                if before_pages > 0:
                    boundary = next((page for page in pages if int(page.get("pageNumber") or 0) == before_pages + 1), None)
                    if boundary and _revision_page_needs_reproofreading(boundary):
                        # 旧文件第一页的上一页换成了新内容，重新校对这一页即可。
                        boundary["proofreadingDone"] = False
                        boundary.setdefault("stageStatus", {}).pop("proofreading", None)
                        boundary.pop("failureStage", None)
                        boundary.pop("failureMessage", None)
                        boundary["status"] = "已完成标点"
                progress = processing_scheduler.Scheduler._stage_progress(document, checkpoint, total_pages)
                task.update(
                    mode=mode, chunkSize=chunk_size, totalPages=total_pages,
                    completedPages=progress["ocr"]["done"], finalizedPages=progress["proofreading"]["done"],
                    stageProgress=progress,
                    failedPages=[{"pageNumber": page["pageNumber"], "stage": page.get("failureStage"),
                                  "message": page.get("failureMessage", "")} for page in pages if page.get("failureStage")],
                    status="排队中", message="已更新原件，等待处理", finishedAt="",
                    activeStages={}, pausedForRegistration=False,
                    currentPage=0, currentPageStage="", currentPageProgress=0,
                )
                document["status"] = "排队中"
                connection.execute(
                    "UPDATE processing_jobs SET phase='body',status='queued',retry_at=0,source_path=?,mode=?,chunk_size=?,updated_at=? WHERE document_id=?",
                    (relative.as_posix(), mode, chunk_size, stamp, document_id))
                job.update(phase="body", status="queued", retry_at=0, source_path=relative.as_posix())
                processing_scheduler.save_job_state(sys.modules[__name__], connection, job, document, checkpoint)
            else:
                connection.execute("UPDATE processing_jobs SET mode=?,chunk_size=?,updated_at=? WHERE document_id=?",
                                   (mode, chunk_size, stamp, document_id))
                task.update(mode=mode, chunkSize=chunk_size, revision=int(task.get("revision") or 0) + 1,
                            metadataSnapshot=processing_scheduler.metadata(document))
                connection.execute("UPDATE documents SET payload=?,updated_at=?,version=version+1 WHERE id=?",
                                   (document_payload(document), stamp, document_id))
                record_change(connection, "document", document_id, timestamp=stamp)
                bump_sync_version(connection)

            for row in upload_rows:
                connection.execute(
                    "UPDATE pending_uploads SET status='registered',document_id=?,path='',updated_at=? WHERE id=?",
                    (document_id, time.time(), row["id"]))
            result = {"document": public_processing_document(connection, document_id, user)}
        for row in upload_rows:
            uploads.remove_file(row)
        return result
    finally:
        if merged_path:
            merged_path.unlink(missing_ok=True)
        if held:
            worker.release_document(document_id)


_scheduler_worker = None
_semantic_worker = None
_embedding_client = EmbeddingClient()


@asynccontextmanager
async def _lifespan(_: FastAPI):
    global _scheduler_worker, _semantic_worker
    with database():
        pass
    uploads.start_cleanup()
    try:
        if semantic_enabled():
            _semantic_worker = SemanticWorker(database, _embedding_client)
            _semantic_worker.start()
        if os.getenv("PROCESSING_SCHEDULER_ENABLED", "true").lower() not in {"0", "false", "no"}:
            _scheduler_worker = processing_scheduler.Scheduler(sys.modules[__name__])
            _scheduler_worker.start()
        yield
    finally:
        uploads.stop_cleanup()
        if _semantic_worker:
            _semantic_worker.stop()
        if _scheduler_worker:
            _scheduler_worker.stop()


app.router.lifespan_context = _lifespan


@app.post("/api/conversation-files/upload")
async def upload_conversation_file(
    attachment: UploadFile = File(...),
    conversationId: str = Form(...),
    attachmentId: str = Form(...),
) -> dict[str, Any]:
    user = current_user()
    conversation_id = conversationId.strip()
    attachment_id = attachmentId.strip()
    if not conversation_id or not attachment_id:
        raise HTTPException(status_code=400, detail="conversationId 和 attachmentId 不能为空")

    with database() as connection:
        require_owned_conversation(connection, conversation_id, user)
        existing = connection.execute("SELECT conversation_id FROM conversation_files WHERE id = ?", (attachment_id,)).fetchone()
        if existing and existing["conversation_id"] != conversation_id:
            raise HTTPException(status_code=404, detail="conversation attachment not found")

    content = await attachment.read()
    mime_type = attachment.content_type or mimetypes.guess_type(attachment.filename or "")[0] or "application/octet-stream"
    try:
        extraction = extract_file_content(content, attachment.filename or "", mime_type)
    except FileExtractionError as exc:
        raise HTTPException(status_code=415, detail=str(exc)) from exc

    timestamp = now_iso()
    asset = write_asset_file(
        content,
        document_id=f"conversation-{conversation_id}",
        page_id=attachment_id,
        role="attachment",
        mime_type=mime_type,
        original_name=attachment.filename or "",
    )

    try:
        with database() as connection:
            with connection:
                require_owned_conversation(connection, conversation_id, user)
                existing = connection.execute("SELECT conversation_id FROM conversation_files WHERE id = ?", (attachment_id,)).fetchone()
                if existing and existing["conversation_id"] != conversation_id:
                    raise HTTPException(status_code=404, detail="conversation attachment not found")
                file_record = upsert_conversation_file_record(
                    connection,
                    attachment_id=attachment_id,
                    conversation_id=conversation_id,
                    asset=asset,
                    extraction=extraction,
                    timestamp=timestamp,
                )
                cursor = bump_sync_version(connection)
        return {
            "status": "ok",
            "attachment": file_record,
            "needsOcr": bool(extraction.get("needsOcr")),
            "syncCursor": str(cursor),
        }
    except sqlite3.Error as exc:
        raise HTTPException(status_code=500, detail=f"对话附件保存失败：{exc}") from exc


@app.put("/api/conversation-files/{attachment_id}/text")
def update_conversation_file_text(
    attachment_id: str,
    payload: ConversationFileTextPayload,
) -> dict[str, Any]:
    user = current_user()
    timestamp = now_iso()
    with database() as connection:
        with connection:
            require_owned_conversation_file(connection, attachment_id, user)
            connection.execute(
                """
                UPDATE conversation_files
                SET extracted_text = ?, extraction_status = ?, warnings = ?, updated_at = ?
                WHERE id = ?
                """,
                (
                    payload.extractedText[:60_000],
                    payload.status,
                    json_dump([str(value) for value in payload.warnings if str(value)]),
                    timestamp,
                    attachment_id,
                ),
            )
            row = connection.execute(
                "SELECT * FROM conversation_files WHERE id = ?",
                (attachment_id,),
            ).fetchone()
            cursor = bump_sync_version(connection)
    return {"status": "ok", "attachment": public_conversation_file(row), "syncCursor": str(cursor)}


@app.delete("/api/conversation-files/{attachment_id}")
def delete_conversation_file(attachment_id: str) -> dict[str, Any]:
    user = current_user()
    timestamp = now_iso()
    with database() as connection:
        with connection:
            require_owned_conversation_file(connection, attachment_id, user)
            connection.execute(
                "UPDATE conversation_files SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL",
                (timestamp, timestamp, attachment_id),
            )
            cursor = bump_sync_version(connection)
    return {"status": "ok", "attachmentId": attachment_id, "syncCursor": str(cursor)}


@app.post("/api/conversation-shares")
def create_conversation_share(
    payload: ConversationSharePayload,
) -> dict[str, Any]:
    user = current_user()
    conversation_id = str(payload.conversationId or "").strip()
    timestamp = now_iso()
    with database() as connection:
        conversation = require_owned_conversation(connection, conversation_id, user)
        selected_ids = validate_share_selection(conversation, payload.turnIds)
        existing = connection.execute(
            "SELECT id, token FROM conversation_shares WHERE conversation_id = ? AND active = 1 AND deleted_at IS NULL",
            (conversation_id,),
        ).fetchone()
        share_id = existing["id"] if existing else secrets.token_hex(12)
        token = existing["token"] if existing else secrets.token_urlsafe(24)
        with connection:
            if existing:
                connection.execute(
                    "UPDATE conversation_shares SET selected_turn_ids = ?, content = ?, updated_at = ? WHERE id = ?",
                    (json_dump(selected_ids), json_dump({"title": conversation.get("title") or "分享的对话", "turns": conversation_share_turns(conversation, selected_ids)}), timestamp, share_id),
                )
            else:
                connection.execute(
                    "INSERT INTO conversation_shares(id, token, conversation_id, selected_turn_ids, content, active, created_at, updated_at) "
                    "VALUES(?, ?, ?, ?, ?, 1, ?, ?)",
                    (share_id, token, conversation_id, json_dump(selected_ids), json_dump({"title": conversation.get("title") or "分享的对话", "turns": conversation_share_turns(conversation, selected_ids)}), timestamp, timestamp),
                )
            bump_sync_version(connection)
    return {"shareId": share_id, "token": token, "selectedTurnIds": selected_ids, "updatedAt": timestamp}


@app.put("/api/conversation-shares/{token}")
def update_conversation_share(
    token: str,
    payload: ConversationSharePayload,
) -> dict[str, Any]:
    user = current_user()
    timestamp = now_iso()
    with database() as connection:
        row = connection.execute(
            "SELECT id, conversation_id FROM conversation_shares WHERE token = ? AND active = 1 AND deleted_at IS NULL",
            (token,),
        ).fetchone()
        if not row or row["conversation_id"] != str(payload.conversationId or "").strip():
            raise HTTPException(status_code=404, detail="分享链接不存在或已失效")
        conversation = require_owned_conversation(connection, row["conversation_id"], user)
        selected_ids = validate_share_selection(conversation, payload.turnIds)
        with connection:
            connection.execute(
                "UPDATE conversation_shares SET selected_turn_ids = ?, content = ?, updated_at = ? WHERE id = ?",
                (json_dump(selected_ids), json_dump({"title": conversation.get("title") or "分享的对话", "turns": conversation_share_turns(conversation, selected_ids)}), timestamp, row["id"]),
            )
            bump_sync_version(connection)
    return {"shareId": row["id"], "token": token, "selectedTurnIds": selected_ids, "updatedAt": timestamp}


@app.delete("/api/conversation-shares/{token}")
def delete_conversation_share(token: str) -> dict[str, Any]:
    user = current_user()
    timestamp = now_iso()
    with database() as connection:
        with connection:
            row = connection.execute(
                "SELECT conversation_id FROM conversation_shares WHERE token = ? AND active = 1 AND deleted_at IS NULL",
                (token,),
            ).fetchone()
            if not row:
                raise HTTPException(status_code=404, detail="share link not found or expired")
            require_owned_conversation(connection, row["conversation_id"], user)
            cursor = connection.execute(
                "UPDATE conversation_shares SET active = 0, deleted_at = ?, updated_at = ? "
                "WHERE token = ? AND active = 1 AND deleted_at IS NULL",
                (timestamp, timestamp, token),
            )
            if cursor.rowcount:
                bump_sync_version(connection)
    if not cursor.rowcount:
        raise HTTPException(status_code=404, detail="分享链接不存在或已失效")
    return {"status": "ok", "token": token, "updatedAt": timestamp}


@app.get("/api/conversation-shares/{token}")
def get_conversation_share(token: str) -> dict[str, Any]:
    with database() as connection:
        row = connection.execute(
            "SELECT conversation_id, selected_turn_ids, content FROM conversation_shares "
            "WHERE token = ? AND active = 1 AND deleted_at IS NULL",
            (token,),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="分享链接不存在或已失效")
        conversation = get_conversation_for_share(connection, row["conversation_id"])
        snapshot = json_load(row["content"]) if row["content"] else {}
        if not isinstance(snapshot, dict):
            snapshot = {}
        return {
            "title": str(snapshot.get("title") or conversation.get("title") or "分享的对话"),
            "turns": snapshot.get("turns") if isinstance(snapshot.get("turns"), list) else conversation_share_turns(conversation, json_load(row["selected_turn_ids"])),
        }

@app.post("/api/auth/register")
def register(credentials: Credentials) -> dict[str, Any]:
    if AUTH_MODE == "sso":
        # 统一注册由 SSO 提供。
        raise HTTPException(status_code=410, detail="请前往统一登录 /login 注册")
    username = credentials.username.strip()
    if not username:
        raise HTTPException(status_code=400, detail="账号不能为空")
    if len(username) < 2:
        raise HTTPException(status_code=400, detail="账号至少需要2个字符")
    if len(credentials.password) < 6:
        raise HTTPException(status_code=400, detail="密码至少需要6个字符")
    with database() as connection:
        try:
            user = insert_user(connection, username, credentials.password, False)
        except sqlite3.IntegrityError as exc:
            raise HTTPException(status_code=409, detail="账号已存在") from exc
    token = create_session(user)
    return {"token": token, "user": user}


@app.post("/api/auth/login")
def login(credentials: Credentials) -> dict[str, Any]:
    if AUTH_MODE == "sso":
        raise HTTPException(status_code=410, detail="请前往统一登录 /login 登录")
    with database() as connection:
        row = connection.execute("SELECT id,username,is_admin FROM users WHERE username=? AND password_hash=? AND deleted_at IS NULL", (credentials.username.strip(), hash_password(credentials.password))).fetchone()
    if not row:
        raise HTTPException(status_code=401, detail="账号或密码错误")
    user = {"id": row["id"], "username": row["username"], "isAdmin": bool(row["is_admin"])}
    token = create_session(user)
    return {"token": token, "user": user}


@app.get("/api/auth/me")
def me() -> dict[str, Any]:
    return {"user": current_user()}


@app.post("/api/auth/logout")
def logout(request: Request) -> dict[str, str]:
    if AUTH_MODE != "sso":
        token = (request.headers.get("authorization") or "").removeprefix("Bearer ").strip()
        SESSIONS.pop(token, None)
    return {"status": "ok"}


@app.get("/api/admin/users")
def list_users() -> list[dict[str, Any]]:
    user = current_user()
    require_admin(user)
    with database() as connection:
        return [{"id": r["id"], "username": r["username"], "isAdmin": bool(r["is_admin"]), "role": "admin" if r["is_admin"] else "user", "createdAt": r["created_at"]} for r in connection.execute("SELECT id, username, is_admin, created_at FROM users WHERE deleted_at IS NULL ORDER BY is_admin DESC, username").fetchall()]


@app.post("/api/admin/users")
def create_user(payload: UserCreate) -> dict[str, Any]:
    if AUTH_MODE == "sso":
        raise HTTPException(status_code=410, detail="账户由统一登录管理")
    admin = current_user()
    require_admin(admin)
    try:
        with database() as connection:
            return insert_user(connection, payload.username.strip(), payload.password, payload.isAdmin)
    except sqlite3.IntegrityError as exc:
        raise HTTPException(status_code=409, detail="账号已存在") from exc


@app.delete("/api/admin/users/{user_id}")
def delete_user(user_id: int) -> dict[str, str]:
    if AUTH_MODE == "sso":
        raise HTTPException(status_code=410, detail="账户由统一登录管理")
    user = current_user()
    require_admin(user)
    if user_id == user["id"]:
        raise HTTPException(status_code=400, detail="不能删除当前管理员")
    with database() as connection:
        row = connection.execute("SELECT id, is_admin FROM users WHERE id=? AND deleted_at IS NULL", (user_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="用户不存在")
        if row["is_admin"]:
            ensure_admin_remains(connection)
        with connection:
            connection.execute("DELETE FROM users WHERE id=?", (user_id,))
            retrieval.cleanup_deleted(connection)
    purge_sessions_for(user_id)
    return {"status": "ok"}


@app.patch("/api/admin/users/{user_id}")
def set_user_admin(user_id: int, payload: UserAdminUpdate) -> dict[str, Any]:
    user = current_user()
    require_admin(user)
    if user_id == user["id"]:
        raise HTTPException(status_code=400, detail="不能修改当前账户的管理员状态")
    with database() as connection:
        row = connection.execute("SELECT id, is_admin FROM users WHERE id=? AND deleted_at IS NULL", (user_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="用户不存在")
        if row["is_admin"] and not payload.isAdmin:
            ensure_admin_remains(connection)
        with connection:
            connection.execute("UPDATE users SET is_admin=? WHERE id=? AND deleted_at IS NULL", (int(payload.isAdmin), user_id))
    purge_sessions_for(user_id)
    return {"id": user_id, "isAdmin": payload.isAdmin}


def _require_service_token(request: Request, sites: tuple[str, ...]) -> None:
    payload = verify_service_token(request.headers.get("x-wenqu-service"), os.getenv("SERVICE_TOKEN_SECRET", ""))
    if not payload or payload.get("site") not in sites:
        raise HTTPException(status_code=403, detail="需要服务令牌")


@app.get("/api/admin/admin")
def list_admins() -> dict[str, Any]:
    current_user()
    with database() as connection:
        return {"admins": [{"accountId": r["sso_account_id"], "localId": r["id"], "username": r["username"]} for r in connection.execute("SELECT id, sso_account_id, username FROM users WHERE is_admin=1 AND deleted_at IS NULL").fetchall()]}


@app.put("/api/admin/admin/{account_id}")
def appoint_admin(account_id: str, request: Request) -> dict[str, Any]:
    _require_service_token(request, ("history", "literature"))
    with database() as connection:
        row = connection.execute("SELECT id FROM users WHERE sso_account_id=?", (account_id,)).fetchone()
        with connection:
            if row:
                connection.execute("UPDATE users SET is_admin=1 WHERE id=?", (row["id"],))
            else:
                connection.execute("INSERT INTO users(username, password_hash, is_admin, created_at, sso_account_id) VALUES(?, '', 1, ?, ?)", (account_id, now_iso(), account_id))
    return {"ok": True, "accountId": account_id}


@app.delete("/api/admin/admin/{account_id}")
def revoke_admin(account_id: str, request: Request) -> dict[str, Any]:
    _require_service_token(request, ("history", "literature"))
    with database() as connection:
        with connection:
            info = connection.execute("UPDATE users SET is_admin=0 WHERE sso_account_id=? AND is_admin=1 AND deleted_at IS NULL", (account_id,))
        if info.rowcount == 0:
            raise HTTPException(status_code=404, detail="不是管理员")
    return {"ok": True, "accountId": account_id}


@app.get("/api/sso/account/{account_id}")
def get_sso_account(account_id: str, request: Request) -> dict[str, Any]:
    _require_service_token(request, ("history", "literature"))
    with database() as connection:
        row = connection.execute("SELECT id, username, is_admin FROM users WHERE sso_account_id=? AND deleted_at IS NULL", (account_id,)).fetchone()
    if not row:
        return {"exists": False}
    return {"exists": True, "id": row["id"], "username": row["username"], "role": "admin" if row["is_admin"] else "user"}


@app.delete("/api/sso/account/{account_id}")
def delete_sso_account(account_id: str, request: Request) -> dict[str, Any]:
    _require_service_token(request, ("history", "literature"))
    with database() as connection:
        row = connection.execute("SELECT id FROM users WHERE sso_account_id=? AND deleted_at IS NULL", (account_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="账号不存在")
        with connection:
            connection.execute("UPDATE users SET username=?, sso_account_id=NULL, deleted_at=? WHERE id=?", (f"deleted_{row['id']}", now_iso(), row["id"]))
    return {"ok": True, "id": row["id"]}


@app.post("/api/sso/account/{from_id}/rebind")
def rebind_sso_account(from_id: str, payload: RebindPayload, request: Request) -> dict[str, Any]:
    _require_service_token(request, ("history", "literature"))
    to_id = payload.toId.strip()
    if not to_id:
        raise HTTPException(status_code=400, detail="缺少目标账号")
    with database() as connection:
        row = connection.execute("SELECT id FROM users WHERE sso_account_id=? AND deleted_at IS NULL", (from_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="账号不存在")
        occupied = connection.execute("SELECT 1 FROM users WHERE sso_account_id=? AND deleted_at IS NULL", (to_id,)).fetchone()
        if occupied:
            raise HTTPException(status_code=409, detail="目标位置账号已存在")
        with connection:
            connection.execute("UPDATE users SET sso_account_id=? WHERE id=?", (to_id, row["id"]))
    return {"ok": True, "id": row["id"]}


def require_visible_document_page(
    connection: sqlite3.Connection,
    user: dict[str, Any],
    document_id: str,
    page_id: str,
) -> None:
    row = connection.execute(
        """
        SELECT p.id
        FROM document_pages AS p
        JOIN documents AS d ON d.id = p.document_id
        WHERE d.id = ?
          AND p.id = ?
          AND d.deleted_at IS NULL
          AND p.deleted_at IS NULL
          AND (d.visibility = 'public' OR d.owner_id = ?)
        """,
        (document_id, page_id, user["id"]),
    ).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="文献页不存在或不可见")


@app.get("/api/documents/{document_id}/pages")
def get_document_pages(document_id: str) -> dict[str, Any]:
    """整本页数据（含正文），供首屏按文档懒加载。"""
    user = current_user()
    with database() as connection:
        row = connection.execute(
            "SELECT updated_at FROM documents WHERE id=? AND deleted_at IS NULL "
            "AND (visibility='public' OR owner_id=?)",
            (document_id, user["id"]),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="文献不存在或不可见")
        pages = load_document_pages(connection, document_id)
        rehydrate_document_assets(connection, {"id": document_id, "pages": pages})
        return {
            "documentId": document_id,
            "documentUpdatedAt": row["updated_at"],
            "pages": pages,
        }


@app.get("/api/documents/{document_id}/pages/{page_id}")
def get_document_page(document_id: str, page_id: str) -> dict[str, Any]:
    """单页正文（含资源地址），供阅读器按页懒加载。"""
    user = current_user()
    with database() as connection:
        require_visible_document_page(connection, user, document_id, page_id)
        row = connection.execute(
            "SELECT payload FROM document_pages WHERE id=? AND document_id=? AND deleted_at IS NULL",
            (page_id, document_id),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="文献页不存在或不可见")
        page = json_load(row["payload"])
        rehydrate_document_assets(connection, {"id": document_id, "pages": [page]})
        return {"documentId": document_id, "page": page}


@app.get("/api/documents/{document_id}/pages/{page_id}/reader-content")
def get_page_reader_content(document_id: str, page_id: str):
    user = current_user()
    with database() as connection:
        require_visible_document_page(connection, user, document_id, page_id)
        row = connection.execute("SELECT payload FROM document_pages WHERE id=? AND document_id=?", (page_id, document_id)).fetchone()
        page = json_load(row["payload"])
        rehydrate_document_assets(connection, {"id": document_id, "pages": [page]})
        layout = connection.execute("SELECT layout FROM page_reader_indexes WHERE page_id=? AND document_id=?", (page_id, document_id)).fetchone()
        return reader_content.build_reader_content(json_load(layout["layout"]) if layout else {}, page)


@app.get("/api/documents/{document_id}/outline")
def get_document_outline(document_id: str):
    user = current_user()
    with database() as connection:
        row = connection.execute("SELECT payload FROM documents WHERE id=? AND deleted_at IS NULL AND (visibility='public' OR owner_id=?)", (document_id, user["id"])).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="文献不存在或不可见")
        document = json_load(row["payload"])
        document["pages"] = [json_load(p["payload"]) for p in connection.execute("SELECT payload FROM document_pages WHERE document_id=? AND deleted_at IS NULL ORDER BY page_number", (document_id,))]
        return outline_service.build_outline(document)


@app.get("/api/documents/{document_id}/visual-catalog")
def get_document_visual_catalog(document_id: str):
    user = current_user()
    with database() as connection:
        row = connection.execute("SELECT payload FROM documents WHERE id=? AND deleted_at IS NULL AND (visibility='public' OR owner_id=?)", (document_id, user["id"])).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="文献不存在或不可见")
        document = json_load(row["payload"])
        document["pages"] = [json_load(p["payload"]) for p in connection.execute("SELECT payload FROM document_pages WHERE document_id=? AND deleted_at IS NULL ORDER BY page_number", (document_id,))]
        return reader_content.build_visual_catalog(document)


@app.get("/api/documents/{document_id}/pages/{page_id}/reader-index")
def get_page_reader_index(document_id: str, page_id: str) -> dict[str, Any]:
    user = current_user()
    with database() as connection:
        require_visible_document_page(connection, user, document_id, page_id)
        return reader_index.load_reader_index(connection, document_id, page_id)


@app.get("/api/documents/{document_id}/pages/{page_id}/annotation")
def get_page_annotation(
    document_id: str,
    page_id: str,
) -> dict[str, str]:
    user = current_user()
    with database() as connection:
        require_visible_document_page(connection, user, document_id, page_id)
        row = connection.execute(
            "SELECT content, updated_at FROM page_annotations WHERE user_id = ? AND page_id = ?",
            (user["id"], page_id),
        ).fetchone()
    return {
        "content": row["content"] if row else "",
        "updatedAt": row["updated_at"] if row else "",
    }


@app.put("/api/documents/{document_id}/pages/{page_id}/annotation")
def put_page_annotation(
    document_id: str,
    page_id: str,
    payload: PageAnnotationUpdate,
) -> dict[str, str]:
    user = current_user()
    timestamp = now_iso()
    with database() as connection:
        require_visible_document_page(connection, user, document_id, page_id)
        with connection:
            if payload.content:
                connection.execute(
                    """
                    INSERT INTO page_annotations(user_id, document_id, page_id, content, updated_at)
                    VALUES(?, ?, ?, ?, ?)
                    ON CONFLICT(user_id, page_id) DO UPDATE SET
                        document_id = excluded.document_id,
                        content = excluded.content,
                        updated_at = excluded.updated_at
                    """,
                    (user["id"], document_id, page_id, payload.content, timestamp),
                )
            else:
                connection.execute(
                    "DELETE FROM page_annotations WHERE user_id = ? AND page_id = ?",
                    (user["id"], page_id),
                )
    return {"status": "ok", "content": payload.content, "updatedAt": timestamp}

@app.get("/api/documents/{document_id}/reading-progress")
def get_reading_progress(document_id: str) -> dict[str, Any]:
    user = current_user()
    with database() as connection:
        document = connection.execute(
            "SELECT id FROM documents WHERE id = ? AND deleted_at IS NULL "
            "AND (visibility = 'public' OR owner_id = ?)",
            (document_id, user["id"]),
        ).fetchone()
        if not document:
            raise HTTPException(status_code=404, detail="\u6587\u732e\u4e0d\u5b58\u5728\u6216\u4e0d\u53ef\u89c1")
        row = connection.execute(
            "SELECT page_id, page_number, updated_at FROM reading_progress "
            "WHERE user_id = ? AND document_id = ?",
            (user["id"], document_id),
        ).fetchone()
    return {
        "pageId": row["page_id"] if row else "",
        "pageNumber": row["page_number"] if row else None,
        "updatedAt": row["updated_at"] if row else "",
    }


@app.put("/api/documents/{document_id}/pages/{page_id}/text")
def put_page_text(document_id: str, page_id: str, payload: PageTextPayload) -> dict[str, Any]:
    """保存一页的整理文本。

    只写这一页并标记 `manualText`：自动处理阶段与整库 push 都不会再覆盖它，
    回包是服务端权威的整页数据（含重建后的阅览器索引状态）。
    """
    user = current_user()
    timestamp = now_iso()
    with database() as connection:
        with connection:
            connection.execute("BEGIN IMMEDIATE")
            require_owned_document(connection, document_id, user)
            row = connection.execute(
                "SELECT payload FROM document_pages WHERE id=? AND document_id=? AND deleted_at IS NULL",
                (page_id, document_id),
            ).fetchone()
            if not row:
                raise HTTPException(status_code=404, detail="页面不存在")
            page = json_load(row["payload"])
            text = payload.text
            if text == (page.get("punctuatedText") or ""):
                return {"page": page, "updatedAt": page.get("updatedAt") or timestamp}
            page["punctuatedText"] = text
            # 人工改了正文，模型标注的段落号与题名不再对应，清空后由下一次处理重算。
            page.pop("outlineItems", None)
            page.pop("punctuationDraftOutline", None)
            page["status"] = "已保存文字" if text else "待整理"
            page["manualText"] = True
            page["manualTextAt"] = timestamp
            page["updatedAt"] = timestamp
            page["hasText"] = bool(text or page.get("ocrText"))
            page["textLength"] = len(text or page.get("ocrText") or "")
            page["hasProcessedText"] = bool(text)
            source_pdf = document_source_pdf(connection, document_id)
            reader_index.reconcile_reader_index(connection, document_id, page, timestamp, source_pdf=source_pdf)
            upsert_document_pages(connection, document_id, [page], timestamp, sweep=False)
            connection.execute(
                "UPDATE documents SET updated_at=?, version=version+1 WHERE id=? AND deleted_at IS NULL",
                (timestamp, document_id),
            )
            bump_sync_version(connection)
    return {"page": page, "updatedAt": timestamp}


@app.put("/api/documents/{document_id}/reading-progress")
def put_reading_progress(document_id: str, payload: ReadingProgressUpdate) -> dict[str, Any]:
    user = current_user()
    timestamp = now_iso()
    with database() as connection, connection:
        require_visible_document_page(connection, user, document_id, payload.pageId)
        page = connection.execute(
            "SELECT page_number FROM document_pages WHERE id = ? AND document_id = ?",
            (payload.pageId, document_id),
        ).fetchone()
        connection.execute(
            """
            INSERT INTO reading_progress(user_id, document_id, page_id, page_number, updated_at)
            VALUES(?, ?, ?, ?, ?)
            ON CONFLICT(user_id, document_id) DO UPDATE SET
                page_id = excluded.page_id,
                page_number = excluded.page_number,
                updated_at = excluded.updated_at
            """,
            (user["id"], document_id, payload.pageId, page["page_number"], timestamp),
        )
    return {"pageId": payload.pageId, "pageNumber": page["page_number"], "updatedAt": timestamp}


@app.get("/api/bootstrap")
def bootstrap(request: Request) -> dict[str, Any]:
    user = current_user()
    with database() as connection:
        return build_snapshot(connection, user, indexed_pages=pages_index_requested(request))


# 长轮询：客户端挂起等待新增量，最多等这么久，收到变化就立即返回。
CHANGES_WAIT_DEFAULT_SECONDS = 20.0
CHANGES_WAIT_MAX_SECONDS = 25.0
CHANGES_WAIT_POLL_SECONDS = 1.0
# 一次增量要带回的页正文超过这个数量时，直接让客户端重建索引状态：
# 长时间离线期间整本文献被处理，逐页正文负载远大于重新拉一份页索引。
CHANGES_RESET_PAGE_LIMIT = 300


def _changes_payload(connection: sqlite3.Connection, user: dict[str, Any], since: int) -> dict[str, Any]:
    """返回 since 之后的页级变化。entity 粒度：document / page / conversation。"""
    cursor = change_cursor(connection)
    if since < 0 or since > cursor:
        return {"reset": True, "cursor": str(cursor)}
    rows = connection.execute(
        """
        SELECT c.entity, c.entity_id, c.document_id, c.op, MAX(c.seq) AS seq
        FROM change_log c
        WHERE c.seq > ?
          AND (
            (c.entity = 'shelf' AND c.entity_id = ?)
            OR (c.entity = 'conversation' AND NOT EXISTS (
                SELECT 1 FROM conversations cv
                WHERE cv.id = c.entity_id AND cv.owner_id <> ?))
            OR (c.entity = 'document' AND NOT EXISTS (
                SELECT 1 FROM documents d
                WHERE d.id = c.entity_id AND d.visibility <> 'public'
                  AND COALESCE(d.owner_id, -1) <> ?))
            OR (c.entity = 'page' AND NOT EXISTS (
                SELECT 1 FROM documents d
                WHERE d.id = c.document_id AND d.visibility <> 'public'
                  AND COALESCE(d.owner_id, -1) <> ?))
          )
        GROUP BY c.entity, c.entity_id
        ORDER BY seq ASC
        """,
        (since, f"user-{user['id']}", user["id"], user["id"], user["id"]),
    ).fetchall()
    if not rows:
        return {
            "reset": False,
            "cursor": str(cursor),
            "documents": [],
            "pages": [],
            "conversations": [],
            "removed": {"documents": [], "pages": [], "conversations": []},
        }

    document_ids: list[str] = []
    page_ids: list[str] = []
    conversation_ids: list[str] = []
    shelf_changed = False
    removed: dict[str, list[str]] = {
        "documents": [], "pages": [], "conversations": [],
    }
    for row in rows:
        entity = row["entity"]
        if entity == "shelf":
            shelf_changed = True
            continue
        entity_id = str(row["entity_id"])
        target = {
            "document": document_ids,
            "page": page_ids,
            "conversation": conversation_ids,
        }.get(entity)
        if target is None:
            continue
        if row["op"] == "delete":
            removed[entity + "s"].append(entity_id)
        else:
            target.append(entity_id)

    if len(page_ids) > CHANGES_RESET_PAGE_LIMIT:
        return {"reset": True, "cursor": str(cursor)}

    documents = active_payloads(
        connection, "documents", user, entity_ids=document_ids, include_pages=False
    )
    visible_document_ids = {str(item.get("id") or "") for item in documents}
    removed["documents"].extend(
        value for value in document_ids if value not in visible_document_ids
    )

    pages = load_changed_pages(connection, page_ids, user)
    visible_page_ids = {str(entry["page"].get("id") or "") for entry in pages}
    removed["pages"].extend(
        value for value in page_ids if value not in visible_page_ids
    )

    conversations = active_payloads(
        connection, "conversations", user, entity_ids=conversation_ids
    )
    visible_conversation_ids = {str(item.get("id") or "") for item in conversations}
    removed["conversations"].extend(
        value for value in conversation_ids if value not in visible_conversation_ids
    )

    return {
        "reset": False,
        "cursor": str(cursor),
        "documents": documents,
        "pages": pages,
        "conversations": conversations,
        "shelf": load_shelf(connection, user) if shelf_changed else None,
        "removed": {key: sorted(set(values)) for key, values in removed.items()},
    }


@app.get("/api/changes")
def changes(since: int = Query(default=0)) -> dict[str, Any]:
    user = current_user()
    with database() as connection:
        return _changes_payload(connection, user, since)


@app.get("/api/changes/wait")
async def wait_changes(
    request: Request,
    since: int = Query(default=0),
    timeout: float = Query(default=CHANGES_WAIT_DEFAULT_SECONDS),
) -> dict[str, Any]:
    """长轮询端点：有变化、超时或客户端断开时返回。

    返回体与 /api/changes 相同，客户端收到后立即再发下一次请求。这里是普通 JSON
    请求（沿用 Bearer Token），不依赖 SSE 的请求头，也不需要额外改 nginx。
    """
    user = current_user()
    deadline = time.monotonic() + max(1.0, min(timeout, CHANGES_WAIT_MAX_SECONDS))
    current_since = since

    def read(cursor: int) -> dict[str, Any]:
        with database() as connection:
            return _changes_payload(connection, user, cursor)

    def has_visible_changes(payload: dict[str, Any]) -> bool:
        if payload.get("reset") or payload.get("shelf") is not None:
            return True
        if payload.get("documents") or payload.get("pages") or payload.get("conversations"):
            return True
        return any((payload.get("removed") or {}).values())

    while True:
        payload = await run_in_threadpool(read, current_since)
        if has_visible_changes(payload):
            return payload
        if time.monotonic() >= deadline:
            return payload
        if await request.is_disconnected():
            return payload
        # 其他用户的变更只推进游标，不唤醒本次长轮询，避免多用户互相拖高请求频率。
        try:
            current_since = max(current_since, int(payload.get("cursor") or current_since))
        except (TypeError, ValueError):
            pass
        await asyncio.sleep(CHANGES_WAIT_POLL_SECONDS)


@app.get("/api/sync")
def sync(request: Request, cursor: str = Query(default="")) -> dict[str, Any]:
    user = current_user()
    with database() as connection:
        current_cursor = str(get_sync_version(connection))
        if cursor and cursor == current_cursor:
            return {
                "changed": False,
                "syncCursor": current_cursor,
                "documents": [],
                "conversations": [],
            }

        snapshot = build_snapshot(connection, user, indexed_pages=pages_index_requested(request))
        snapshot["changed"] = True
        return snapshot


@app.post("/api/sync/push")
def push(payload: SyncPayload) -> dict[str, Any]:
    user = current_user()
    if payload.schemaVersion != SCHEMA_VERSION:
        raise HTTPException(status_code=409, detail="data schema changed; refresh the page")
    timestamp = now_iso()
    try:
        with database() as connection:
            with connection:
                connection.execute("BEGIN IMMEDIATE")
                upsert_documents(connection, payload.documents, timestamp, user)
                upsert_conversations(connection, payload.conversations, timestamp, user)
                soft_delete_entities(
                    connection,
                    "documents",
                    payload.deletedDocumentIds,
                    timestamp,
                    user,
                )
                soft_delete_entities(
                    connection,
                    "conversations",
                    payload.deletedConversationIds,
                    timestamp,
                    user,
                )
                cursor = bump_sync_version(connection)
                incremental_cursor = change_cursor(connection)
        return {
            "status": "ok",
            "syncCursor": str(cursor),
            "changeCursor": str(incremental_cursor),
            "updatedAt": timestamp,
        }
    except sqlite3.Error as exc:
        raise HTTPException(status_code=500, detail=f"数据库保存失败：{exc}") from exc


@app.put("/api/shelf")
def put_shelf(payload: ShelfSavePayload) -> dict[str, Any]:
    """书架单写：移动、排序、新建/改名/删除文件夹只提交书架本身。

    拖拽一次只发几 KB 的书架 JSON（文件夹 id 与排序），不再连带重传整库文献；
    返回按当前账号拥有的文献重新规范化后的书架。
    """
    user = current_user()
    with database() as connection:
        with connection:
            connection.execute("BEGIN IMMEDIATE")
            save_shelf(connection, user, payload.shelf)
            shelf = load_shelf(connection, user)
    return {"shelf": shelf}


@app.get("/api/embedding/health")
def embedding_health() -> dict[str, Any]:
    return probe_embedding_health()


@app.post("/api/retrieval/query")
def query_retrieval(payload: RetrievalRequest) -> dict[str, Any]:
    user = current_user()
    try:
        with database() as connection:
            return retrieval.retrieve(connection, user, payload, _embedding_client)
    except Exception:
        if payload.progressKey:
            set_progress(payload.progressKey, 0, status="failed", stage="失败", message="材料检索失败，请稍后重试。")
        raise


@app.get("/api/retrieval/progress/{key}")
def retrieval_progress(key: str) -> dict[str, Any]:
    current_user()
    return read_progress(key)


@app.post("/api/retrieval/validate")
def validate_retrieval(payload: EvidenceValidationRequest) -> dict[str, Any]:
    user = current_user()
    with database() as connection:
        return retrieval.validate_evidence(connection, user, payload.evidence)


app.include_router(uploads.router)
