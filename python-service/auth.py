"""Accounts, sessions, and the account management API.

Passwords are PBKDF2-HMAC-SHA256 with a per-account salt. Session tokens are
256-bit random strings of which only the sha256 is stored, so a copy of the
database does not hand out usable sessions.

Public registration creates member accounts. `/accounts/*` remains admin-only.
"""

from __future__ import annotations

import hashlib
import hmac
import logging
import os
import re
import secrets
import sqlite3
from pathlib import Path
from typing import Any, Dict, List, Literal, NamedTuple, Optional

from fastapi import APIRouter, Depends, HTTPException, Response, UploadFile, File, Form, Request
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import BaseModel, Field, field_validator
from PIL import Image
from io import BytesIO

from db import connect, now
from security import (
    limit_requests,
    resolve_safe_upload_path,
    sanitize_avatar_url,
    sanitize_display_name,
    validate_safe_external_url,
)

# Guard against decompression bomb DoS in uploaded profile pictures (max ~4096x4096)
Image.MAX_IMAGE_PIXELS = 16_777_216

log = logging.getLogger("streaming-dashboard")

UPLOAD_DIR = Path(os.environ.get("SC_UPLOAD_DIR", str(Path(__file__).parent / "uploads")))
MAX_PROFILE_PICTURE_MB = int(os.environ.get("SC_MAX_PROFILE_PICTURE_MB", "2"))
MAX_PROFILE_PICTURE_BYTES = MAX_PROFILE_PICTURE_MB * 1024 * 1024
ALLOWED_PICTURE_MIME = frozenset({"image/jpeg", "image/png"})
ALLOWED_PICTURE_EXT = frozenset({".jpg", ".jpeg", ".png"})
ALLOWED_PICTURE_MIME_TYPES = frozenset({"image/jpeg", "image/png"})

# Public base URL for profile picture links returned to the dashboard.
# Set this to the public URL of the service when the browser cannot reach the
# internal bind address (remote deploys, reverse proxy). Defaults to the
# request's base_url for local dev convenience.
SC_BASE_URL = os.environ.get("SC_BASE_URL")

PBKDF2_ITERATIONS = 200_000
SESSION_DAYS = int(os.environ.get("SC_SESSION_DAYS", "30"))
LOCKOUT_MINUTES = int(os.environ.get("SC_LOCKOUT_MINUTES", "15"))
# Stored timestamps are milliseconds, but `retryAfter` answers in seconds.
SESSION_MS = SESSION_DAYS * 86_400_000
LOCKOUT_MS = LOCKOUT_MINUTES * 60_000
MAX_FAILED_ATTEMPTS = 5
MAX_TOTAL_ACCOUNTS = int(os.environ.get("SC_MAX_ACCOUNTS", "200"))
DEFAULT_COLOR = "#6366f1"

DEFAULT_ADMIN_PASSWORD = "admin123"
ADMIN_NAME = (os.environ.get("SC_ADMIN_NAME") or "").strip() or "Admin"
ADMIN_PASSWORD = (os.environ.get("SC_ADMIN_PASSWORD") or "").strip() or DEFAULT_ADMIN_PASSWORD

router = APIRouter()
bearer = HTTPBearer(auto_error=False)

# --------------------------------------------------------------------------- #
# Passwords and tokens
# --------------------------------------------------------------------------- #


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, PBKDF2_ITERATIONS)
    return f"pbkdf2_sha256${PBKDF2_ITERATIONS}${salt.hex()}${digest.hex()}"


def verify_password(password: str, stored: str) -> bool:
    """Constant-time check against a `pbkdf2_sha256$<iters>$<salt>$<digest>` hash."""
    try:
        scheme, iterations, salt, digest = stored.split("$")
        if scheme != "pbkdf2_sha256":
            return False
        candidate = hashlib.pbkdf2_hmac(
            "sha256", password.encode(), bytes.fromhex(salt), int(iterations)
        )
    except ValueError:
        log.warning("unreadable password hash on file; treating it as a mismatch")
        return False
    return hmac.compare_digest(candidate.hex(), digest)


# Dummy hash used during login when accountId is unknown to eliminate timing side-channels.
_DUMMY_PASSWORD_HASH = hash_password(secrets.token_urlsafe(32))


def _resolve_public_base(request: Request) -> str:
    if SC_BASE_URL:
        return SC_BASE_URL.rstrip("/")
    netloc = (request.base_url.netloc or "").strip()
    if any(ch in netloc for ch in (" ", "\t", "\r", "\n", "@", "/", "\\")):
        netloc = "localhost:8000"
    scheme = "https" if request.base_url.scheme == "https" else "http"
    return f"{scheme}://{netloc}".rstrip("/")


def token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def account_view(row: Dict[str, Any]) -> Dict[str, Any]:
    """The account fields a signed-in user or the picker is allowed to see."""
    row = dict(row)
    return {
        "id": row["id"],
        "name": row["name"],
        "role": row["role"],
        "color": row["color"],
        "profilePicture": row.get("profile_picture"),
    }


def admin_account_view(row: Dict[str, Any]) -> Dict[str, Any]:
    row = dict(row)
    return {
        **account_view(row),
        "lockedUntil": row["locked_until"],
        "createdAt": row["created_at"],
        "email": row["name"].lower().replace(" ", ".") + "@streamapp.local",
        "profilePicture": row.get("profile_picture"),
    }


# --------------------------------------------------------------------------- #
# Dependencies
# --------------------------------------------------------------------------- #


class Session(NamedTuple):
    token: str
    account: Dict[str, Any]


def current_session(
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(bearer),
) -> Session:
    """Resolve `Authorization: Bearer *** to a live session, or 401."""
    if credentials is None or credentials.scheme.lower() != "bearer" or not credentials.credentials:
        raise HTTPException(status_code=401, detail="Not signed in")

    with connect() as conn:
        row = conn.execute(
            """
            SELECT a.* FROM sessions s
            JOIN accounts a ON a.id = s.account_id
            WHERE s.token_hash = ? AND s.expires_at > ?
            """,
            (token_hash(credentials.credentials), now()),
        ).fetchone()

    if row is None:
        raise HTTPException(status_code=401, detail="Not signed in")
    return Session(credentials.credentials, dict(row))


def current_account(session: Session = Depends(current_session)) -> Dict[str, Any]:
    return session.account


def require_admin(session: Session = Depends(current_session)) -> Dict[str, Any]:
    # Checked here as well as in the web app: the app's gate is a convenience,
    # this is the actual boundary.
    if session.account["role"] != "admin":
        raise HTTPException(status_code=403, detail="Admin only")
    return session.account


# --------------------------------------------------------------------------- #
# Request bodies
# --------------------------------------------------------------------------- #

Role = Literal["admin", "member"]
COLOR_RE = re.compile(r"#[0-9a-fA-F]{6}")


def check_name(value: str) -> str:
    return sanitize_display_name(value, max_length=40)


def check_color(value: str) -> str:
    if not COLOR_RE.fullmatch(value):
        raise ValueError("color must be #rrggbb")
    return value.lower()


def check_picture_url(value: Optional[str]) -> Optional[str]:
    if value is None or value == "":
        return None
    val = value.strip()
    if val.startswith("/profile-pictures/"):
        cleaned = sanitize_avatar_url(val)
        if not cleaned:
            raise ValueError("Invalid local profile picture path")
        return cleaned
    return validate_safe_external_url(val, require_https=False, max_length=500)


class LoginRequest(BaseModel):
    accountId: int
    password: str = Field(min_length=1, max_length=200)


class AccountCreate(BaseModel):
    name: str = Field(min_length=1, max_length=40)
    password: str = Field(min_length=6, max_length=200)
    role: Role = "member"
    color: str = DEFAULT_COLOR
    profile_picture: Optional[str] = None

    @field_validator("name")
    @classmethod
    def name_ok(cls, value: str) -> str:
        return check_name(value)

    @field_validator("color")
    @classmethod
    def color_ok(cls, value: str) -> str:
        return check_color(value)

    @field_validator("profile_picture")
    @classmethod
    def picture_ok(cls, value: Optional[str]) -> Optional[str]:
        return check_picture_url(value)


class RegistrationRequest(BaseModel):
    name: str = Field(min_length=1, max_length=40)
    password: str = Field(min_length=6, max_length=200)

    @field_validator("name")
    @classmethod
    def name_ok(cls, value: str) -> str:
        return check_name(value)


class AccountPatch(BaseModel):
    name: Optional[str] = Field(default=None, min_length=1, max_length=40)
    role: Optional[Role] = None
    color: Optional[str] = None
    profile_picture: Optional[str] = None
    unlock: bool = False

    @field_validator("name")
    @classmethod
    def name_ok(cls, value: Optional[str]) -> Optional[str]:
        return None if value is None else check_name(value)

    @field_validator("color")
    @classmethod
    def color_ok(cls, value: Optional[str]) -> Optional[str]:
        return None if value is None else check_color(value)

    @field_validator("profile_picture")
    @classmethod
    def picture_ok(cls, value: Optional[str]) -> Optional[str]:
        return check_picture_url(value)


class PasswordReset(BaseModel):
    password: str = Field(min_length=6, max_length=200)


class ProfilePictureUrl(BaseModel):
    picture: Optional[str] = Field(default=None, description="URL to an external image")

    @field_validator("picture")
    @classmethod
    def picture_ok(cls, value: Optional[str]) -> Optional[str]:
        return check_picture_url(value)


def _locked(row: Dict[str, Any], stamp: int) -> bool:
    return bool(row["locked_until"] and row["locked_until"] > stamp)


def _admin_count(conn) -> int:
    return conn.execute("SELECT COUNT(*) AS n FROM accounts WHERE role = 'admin'").fetchone()["n"]


# --------------------------------------------------------------------------- #
# Sign-in
# --------------------------------------------------------------------------- #


@router.get("/auth/profiles", dependencies=[Depends(limit_requests("auth_profiles", 60, 60.0))])
def profiles() -> List[Dict[str, Any]]:
    """Public, by design: this is the Netflix-style profile picker."""
    stamp = now()
    with connect() as conn:
        rows = conn.execute(
            "SELECT id, name, color, profile_picture, locked_until FROM accounts ORDER BY id"
        ).fetchall()
    return [
        {
            "id": row["id"],
            "name": row["name"],
            "color": row["color"],
            "profilePicture": dict(row).get("profile_picture"),
            "locked": _locked(dict(row), stamp),
        }
        for row in rows
    ]


def _open_session(conn, account_id: int, stamp: int) -> str:
    """Store a new 256-bit token by hash and sweep the expired ones."""
    token = secrets.token_urlsafe(32)
    conn.execute(
        "INSERT INTO sessions (token_hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
        (token_hash(token), account_id, stamp, stamp + SESSION_MS),
    )
    # Sweeping on login keeps the table from growing forever without a cron.
    conn.execute("DELETE FROM sessions WHERE expires_at <= ?", (stamp,))
    return token


def create_session(account_id: int) -> str:
    """Convenience helper to create a session token for an account id."""
    with connect() as conn:
        return _open_session(conn, account_id, now())


@router.post("/auth/login", dependencies=[Depends(limit_requests("auth_login", 15, 60.0))])
def login(body: LoginRequest) -> Dict[str, Any]:
    stamp = now()
    outcome: Dict[str, Any] = {}
    failure: Optional[HTTPException] = None

    # The failure is raised only after the block, so a wrong password's strike is
    # committed instead of rolled back by the exception unwinding the transaction.
    with connect() as conn:
        found = conn.execute("SELECT * FROM accounts WHERE id = ?", (body.accountId,)).fetchone()
        row = dict(found) if found else None

        if row is None:
            # Run PBKDF2 against a dummy hash so unknown accountIds take the same
            # time as wrong passwords, preventing timing-based account enumeration.
            verify_password(body.password, _DUMMY_PASSWORD_HASH)
            failure = HTTPException(status_code=401, detail={"message": "Wrong password"})
        elif _locked(row, stamp):
            failure = HTTPException(
                status_code=423,
                detail={
                    "message": "Too many failed attempts",
                    "retryAfter": max(1, (row["locked_until"] - stamp) // 1000),
                },
            )
        elif not verify_password(body.password, row["password_hash"]):
            # Incremented in SQL so concurrent attempts cannot lose a strike.
            conn.execute(
                "UPDATE accounts SET failed_attempts = failed_attempts + 1 WHERE id = ?",
                (row["id"],),
            )
            attempts = conn.execute(
                "SELECT failed_attempts AS n FROM accounts WHERE id = ?", (row["id"],)
            ).fetchone()["n"]
            remaining = MAX_FAILED_ATTEMPTS - attempts
            if remaining <= 0:
                conn.execute(
                    "UPDATE accounts SET locked_until = ? WHERE id = ?",
                    (stamp + LOCKOUT_MS, row["id"]),
                )
                failure = HTTPException(
                    status_code=423,
                    detail={
                        "message": "Too many failed attempts",
                        "retryAfter": LOCKOUT_MINUTES * 60,
                    },
                )
            else:
                failure = HTTPException(
                    status_code=401,
                    detail={"message": "Wrong password", "attemptsLeft": remaining},
                )
        else:
            conn.execute(
                "UPDATE accounts SET failed_attempts = 0, locked_until = NULL WHERE id = ?",
                (row["id"],),
            )
            outcome = {"token": _open_session(conn, row["id"], stamp), "account": account_view(row)}

    if failure is not None:
        raise failure
    return outcome


@router.post(
    "/auth/register",
    status_code=201,
    dependencies=[Depends(limit_requests("auth_register", 5, 600.0))],
)
def register(body: RegistrationRequest) -> Dict[str, Any]:
    """Create a member account without requiring an existing session."""
    try:
        with connect() as conn:
            total = conn.execute("SELECT COUNT(*) AS n FROM accounts").fetchone()["n"]
            if total >= MAX_TOTAL_ACCOUNTS:
                raise HTTPException(
                    status_code=403,
                    detail="Maximum number of accounts reached on this server",
                )
            cursor = conn.execute(
                """
                INSERT INTO accounts (name, password_hash, role, color, created_at)
                VALUES (?, ?, 'member', ?, ?)
                """,
                (body.name, hash_password(body.password), DEFAULT_COLOR, now()),
            )
            created = dict(
                conn.execute("SELECT * FROM accounts WHERE id = ?", (cursor.lastrowid,)).fetchone()
            )
    except sqlite3.IntegrityError:
        raise HTTPException(status_code=409, detail="An account with that name already exists")
    log.info("created member account %r through public registration", created["name"])
    return account_view(created)


@router.post("/auth/logout", status_code=204)
def logout(session: Session = Depends(current_session)) -> Response:
    with connect() as conn:
        conn.execute("DELETE FROM sessions WHERE token_hash = ?", (token_hash(session.token),))
    return Response(status_code=204)


@router.get("/auth/me")
def me(account: Dict[str, Any] = Depends(current_account)) -> Dict[str, Any]:
    return account_view(account)


# --------------------------------------------------------------------------- #
# Account management (admin only)
# --------------------------------------------------------------------------- #


@router.get("/accounts")
def list_accounts(_: Dict[str, Any] = Depends(require_admin)) -> List[Dict[str, Any]]:
    with connect() as conn:
        rows = conn.execute("SELECT * FROM accounts ORDER BY id").fetchall()
    return [admin_account_view(dict(row)) for row in rows]


@router.post("/accounts", status_code=201)
def create_account(
    body: AccountCreate, _: Dict[str, Any] = Depends(require_admin)
) -> Dict[str, Any]:
    try:
        with connect() as conn:
            cursor = conn.execute(
                """
                INSERT INTO accounts (name, password_hash, role, color, profile_picture, created_at)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (body.name, hash_password(body.password), body.role, body.color, body.profile_picture, now()),
            )
            created = dict(
                conn.execute("SELECT * FROM accounts WHERE id = ?", (cursor.lastrowid,)).fetchone()
            )
    except sqlite3.IntegrityError:
        raise HTTPException(status_code=409, detail="An account with that name already exists")
    log.info("created %s account %r", created["role"], created["name"])
    return admin_account_view(created)


@router.patch("/accounts/{account_id}")
def update_account(
    account_id: int, body: AccountPatch, admin: Dict[str, Any] = Depends(require_admin)
) -> Dict[str, Any]:
    try:
        with connect() as conn:
            found = conn.execute("SELECT * FROM accounts WHERE id = ?", (account_id,)).fetchone()
            if found is None:
                raise HTTPException(status_code=404, detail="No such account")
            row = dict(found)

            if body.role == "member" and row["role"] == "admin" and _admin_count(conn) < 2:
                raise HTTPException(status_code=409, detail="Cannot demote the only admin")

            if body.name is not None:
                conn.execute("UPDATE accounts SET name = ? WHERE id = ?", (body.name, account_id))
            if body.role is not None:
                conn.execute("UPDATE accounts SET role = ? WHERE id = ?", (body.role, account_id))
            if body.color is not None:
                conn.execute("UPDATE accounts SET color = ? WHERE id = ?", (body.color, account_id))
            if body.profile_picture is not None:
                conn.execute("UPDATE accounts SET profile_picture = ? WHERE id = ?", (body.profile_picture, account_id))
            if body.unlock:
                conn.execute(
                    "UPDATE accounts SET failed_attempts = 0, locked_until = NULL WHERE id = ?",
                    (account_id,),
                )

            updated = dict(
                conn.execute("SELECT * FROM accounts WHERE id = ?", (account_id,)).fetchone()
            )
    except sqlite3.IntegrityError:
        raise HTTPException(status_code=409, detail="An account with that name already exists")

    log.info("admin %r updated account %r", admin["name"], updated["name"])
    return admin_account_view(updated)


@router.post("/auth/me/password", dependencies=[Depends(limit_requests("auth_password", 5, 300.0))])
def change_own_password(
    body: PasswordReset, account: Dict[str, Any] = Depends(current_account)
) -> Dict[str, Any]:
    """A signed-in user can change their own password without admin involvement."""
    with connect() as conn:
        found = conn.execute("SELECT * FROM accounts WHERE id = ?", (account["id"],)).fetchone()
        if found is None:
            raise HTTPException(status_code=404, detail="No such account")

        conn.execute(
            """
            UPDATE accounts
            SET password_hash = ?, failed_attempts = 0, locked_until = NULL
            WHERE id = ?
            """,
            (hash_password(body.password), account["id"]),
        )
        conn.execute("DELETE FROM sessions WHERE account_id = ?", (account["id"],))
        row = dict(found)

    log.info("account %r changed their own password", row["name"])
    return {"id": row["id"], "name": row["name"]}


@router.post("/auth/me/picture")
def change_own_picture_url(
    body: ProfilePictureUrl, account: Dict[str, Any] = Depends(current_account)
) -> Dict[str, Any]:
    """A signed-in user can set their profile picture via a URL without admin involvement."""
    with connect() as conn:
        found = conn.execute("SELECT * FROM accounts WHERE id = ?", (account["id"],)).fetchone()
        if found is None:
            raise HTTPException(status_code=404, detail="No such account")

        if body.picture is not None:
            conn.execute(
                "UPDATE accounts SET profile_picture = ? WHERE id = ?",
                (body.picture, account["id"]),
            )
        else:
            conn.execute(
                "UPDATE accounts SET profile_picture = NULL WHERE id = ?",
                (account["id"],),
            )

        row = dict(conn.execute("SELECT * FROM accounts WHERE id = ?", (account["id"],)).fetchone())

    log.info("account %r set their profile picture via URL", row["name"])
    return {"id": row["id"], "profilePicture": row.get("profile_picture")}


@router.post("/auth/me/picture/upload", dependencies=[Depends(limit_requests("picture_upload", 10, 300.0))])
def change_own_picture_upload(
    request: Request,
    file: UploadFile = File(...),
    account: Dict[str, Any] = Depends(current_account),
) -> Dict[str, Any]:
    """A signed-in user can upload a profile picture file (JPEG or PNG, max 2 MB)."""
    if not file.filename:
        raise HTTPException(status_code=400, detail="No file provided")

    # Validate extension before reading content.
    ext = Path(file.filename).suffix.lower()
    if ext not in ALLOWED_PICTURE_EXT:
        raise HTTPException(
            status_code=400,
            detail=f"Unsupported file type. Allowed: {', '.join(sorted(ALLOWED_PICTURE_EXT))}",
        )

    contents = file.file.read(MAX_PROFILE_PICTURE_BYTES + 1)
    if len(contents) > MAX_PROFILE_PICTURE_BYTES:
        raise HTTPException(
            status_code=400,
            detail=f"File too large. Maximum is {MAX_PROFILE_PICTURE_MB} MB",
        )

    # Validate it's a real image via Pillow and strip all EXIF/metadata.
    try:
        img = Image.open(BytesIO(contents))
        img.load()
        orig_format = img.format
        if orig_format not in ("JPEG", "PNG"):
            raise HTTPException(status_code=400, detail="File does not appear to be a valid JPEG or PNG image")
        # Normalise to RGB and constrain size.
        max_dim = 512
        if img.width > max_dim or img.height > max_dim:
            ratio = min(max_dim / img.width, max_dim / img.height)
            new_size = (max(1, int(img.width * ratio)), max(1, int(img.height * ratio)))
            img = img.resize(new_size, Image.LANCZOS)
        if img.mode != "RGB":
            img = img.convert("RGB")
        # Rebuild clean image buffer without EXIF / GPS / comment metadata
        clean_img = Image.new("RGB", img.size)
        clean_img.paste(img)
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=400, detail="File is not a readable image") from exc

    # Save the file with canonical path validation.
    out_dir = UPLOAD_DIR
    out_dir.mkdir(parents=True, exist_ok=True)
    stored_name = f"{int(account['id'])}{ext}"
    out_path = resolve_safe_upload_path(out_dir, stored_name)
    clean_img.save(out_path, format=orig_format, optimize=True)

    # Build the public URL the dashboard will use.
    # Strip trailing slash so the user can set SC_BASE_URL with or without one.
    base = _resolve_public_base(request)
    picture_url = f"{base}/profile-pictures/{stored_name}"

    with connect() as conn:
        found = conn.execute("SELECT * FROM accounts WHERE id = ?", (account["id"],)).fetchone()
        if found is None:
            # Unlikely — the account is already authenticated — but guard anyway.
            out_path.unlink(missing_ok=True)
            raise HTTPException(status_code=404, detail="No such account")

        conn.execute(
            "UPDATE accounts SET profile_picture = ? WHERE id = ?",
            (picture_url, account["id"]),
        )

        row = dict(conn.execute("SELECT * FROM accounts WHERE id = ?", (account["id"],)).fetchone())

    log.info("account %r uploaded a profile picture", row["name"])
    return {"id": row["id"], "profilePicture": row.get("profile_picture")}


@router.post("/accounts/{account_id}/password")
def reset_password(
    account_id: int, body: PasswordReset, _: Dict[str, Any] = Depends(require_admin)
) -> Dict[str, Any]:
    with connect() as conn:
        found = conn.execute("SELECT * FROM accounts WHERE id = ?", (account_id,)).fetchone()
        if found is None:
            raise HTTPException(status_code=404, detail="No such account")

        conn.execute(
            """
            UPDATE accounts
            SET password_hash = ?, failed_attempts = 0, locked_until = NULL
            WHERE id = ?
            """,
            (hash_password(body.password), account_id),
        )
        # Whoever held the old password must not keep a working session.
        conn.execute("DELETE FROM sessions WHERE account_id = ?", (account_id,))
        row = dict(found)

    log.info("reset the password for account %r", row["name"])
    return {"id": row["id"], "name": row["name"]}


@router.post("/accounts/{account_id}/picture")
def admin_set_picture_url(
    account_id: int,
    body: ProfilePictureUrl,
    _: Dict[str, Any] = Depends(require_admin),
) -> Dict[str, Any]:
    """An admin can set any user's profile picture via a URL."""
    with connect() as conn:
        found = conn.execute("SELECT * FROM accounts WHERE id = ?", (account_id,)).fetchone()
        if found is None:
            raise HTTPException(status_code=404, detail="No such account")

        if body.picture is not None:
            conn.execute(
                "UPDATE accounts SET profile_picture = ? WHERE id = ?",
                (body.picture, account_id),
            )
        else:
            conn.execute(
                "UPDATE accounts SET profile_picture = NULL WHERE id = ?",
                (account_id,),
            )

        row = dict(conn.execute("SELECT * FROM accounts WHERE id = ?", (account_id,)).fetchone())

    log.info("admin set profile picture URL for account %r", row["name"])
    return {"id": row["id"], "profilePicture": row.get("profile_picture")}


@router.post("/accounts/{account_id}/picture/upload", dependencies=[Depends(limit_requests("admin_picture_upload", 20, 300.0))])
def admin_set_picture_upload(
    request: Request,
    account_id: int,
    file: UploadFile = File(...),
    _: Dict[str, Any] = Depends(require_admin),
) -> Dict[str, Any]:
    """An admin can upload a profile picture file for any user (JPEG/PNG, max 2 MB)."""
    if not file.filename:
        raise HTTPException(status_code=400, detail="No file provided")

    ext = Path(file.filename).suffix.lower()
    if ext not in ALLOWED_PICTURE_EXT:
        raise HTTPException(
            status_code=400,
            detail=f"Unsupported file type. Allowed: {', '.join(sorted(ALLOWED_PICTURE_EXT))}",
        )

    contents = file.file.read(MAX_PROFILE_PICTURE_BYTES + 1)
    if len(contents) > MAX_PROFILE_PICTURE_BYTES:
        raise HTTPException(
            status_code=400,
            detail=f"File too large. Maximum is {MAX_PROFILE_PICTURE_MB} MB",
        )

    try:
        img = Image.open(BytesIO(contents))
        img.load()
        orig_format = img.format
        if orig_format not in ("JPEG", "PNG"):
            raise HTTPException(status_code=400, detail="File does not appear to be a valid JPEG or PNG image")
        max_dim = 512
        if img.width > max_dim or img.height > max_dim:
            ratio = min(max_dim / img.width, max_dim / img.height)
            new_size = (max(1, int(img.width * ratio)), max(1, int(img.height * ratio)))
            img = img.resize(new_size, Image.LANCZOS)
        if img.mode != "RGB":
            img = img.convert("RGB")
        clean_img = Image.new("RGB", img.size)
        clean_img.paste(img)
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=400, detail="File is not a readable image") from exc

    with connect() as conn:
        found = conn.execute("SELECT * FROM accounts WHERE id = ?", (account_id,)).fetchone()
        if found is None:
            raise HTTPException(status_code=404, detail="No such account")

        UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
        stored_name = f"{int(account_id)}{ext}"
        out_path = resolve_safe_upload_path(UPLOAD_DIR, stored_name)
        clean_img.save(out_path, format=orig_format, optimize=True)
        # Strip trailing slash so the user can set SC_BASE_URL with or without one.
        base = _resolve_public_base(request)
        picture_url = f"{base}/profile-pictures/{stored_name}"

        conn.execute(
            "UPDATE accounts SET profile_picture = ? WHERE id = ?",
            (picture_url, account_id),
        )

        row = dict(conn.execute("SELECT * FROM accounts WHERE id = ?", (account_id,)).fetchone())

    log.info("admin uploaded profile picture for account %r", row["name"])
    return {"id": row["id"], "profilePicture": row.get("profile_picture")}


@router.delete("/accounts/{account_id}", status_code=204)
def delete_account(account_id: int, admin: Dict[str, Any] = Depends(require_admin)) -> Response:
    with connect() as conn:
        found = conn.execute("SELECT * FROM accounts WHERE id = ?", (account_id,)).fetchone()
        if found is None:
            raise HTTPException(status_code=404, detail="No such account")
        row = dict(found)

        if row["id"] == admin["id"]:
            raise HTTPException(status_code=409, detail="You cannot delete your own account")
        if row["role"] == "admin" and _admin_count(conn) < 2:
            raise HTTPException(status_code=409, detail="Cannot delete the only admin")

        # library_items, watch_history and sessions go with it (ON DELETE CASCADE).
        conn.execute("DELETE FROM accounts WHERE id = ?", (account_id,))

    log.info("admin %r deleted account %r", admin["name"], row["name"])
    return Response(status_code=204)


# --------------------------------------------------------------------------- #
# Bootstrap
# --------------------------------------------------------------------------- #


def bootstrap_admin() -> None:
    """Seed the first admin, so a fresh install is never an app nobody can enter."""
    using_default = not (os.environ.get("SC_ADMIN_PASSWORD") or "").strip()
    password = ADMIN_PASSWORD

    with connect() as conn:
        if _admin_count(conn):
            return
        conn.execute(
            """
            INSERT INTO accounts (name, password_hash, role, color, created_at)
            VALUES (?, ?, 'admin', ?, ?)
            """,
            (ADMIN_NAME, hash_password(password), DEFAULT_COLOR, now()),
        )

    if using_default:
        log.warning(
            "no SC_ADMIN_PASSWORD set — bootstrapped admin %r with default password %r "
            "(change it from the Admin page or set SC_ADMIN_PASSWORD in .env)",
            ADMIN_NAME,
            DEFAULT_ADMIN_PASSWORD,
        )
    else:
        log.info("bootstrapped admin account %r", ADMIN_NAME)
