"""Per-account saved titles and watch history.

Everything here is scoped by the signed-in account: an account id is never read
from a request body, so one profile cannot write into another's library.

Titles are stored as a snapshot rather than by id alone because the catalogue is
upstream and re-fetching fifty titles to draw a grid is not an option.
"""

from __future__ import annotations

import logging
from typing import Any, Dict, List, Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from pydantic import BaseModel, Field, field_validator

from auth import current_account, require_admin
from db import clean_snapshot, connect, now, parse_snapshot
from security import CONTROL_CHARS_RE, limit_requests, validate_slug

log = logging.getLogger("streaming-dashboard")

router = APIRouter()

MAX_LISTS_PER_ACCOUNT = 30
MAX_ITEMS_PER_LIST = 200


def _scope_slug_sql(scope: Optional[str]) -> str:
    """Return a SQL AND predicate restricting slugs to anime or cinema (non-anime)."""
    if scope == "anime":
        return " AND slug LIKE 'anime-%'"
    if scope == "cinema":
        return " AND slug NOT LIKE 'anime-%'"
    return ""


def _slug_matches_scope(slug: str, scope: Optional[str]) -> bool:
    if scope == "anime":
        return slug.startswith("anime-")
    if scope == "cinema":
        return not slug.startswith("anime-")
    return True


def _clean_text(value: str, limit: int) -> str:
    cleaned = CONTROL_CHARS_RE.sub("", value or "")
    cleaned = cleaned.replace("<", "").replace(">", "").strip()
    return cleaned[:limit]


class SnapshotBody(BaseModel):
    slug: str = Field(min_length=1, max_length=200)
    snapshot: Dict[str, Any] = Field(default_factory=dict)

    @field_validator("slug")
    @classmethod
    def slug_ok(cls, value: str) -> str:
        return validate_slug(value)

    @field_validator("snapshot")
    @classmethod
    def require_a_name(cls, value: Dict[str, Any]) -> Dict[str, Any]:
        if not str(value.get("name") or "").strip():
            raise ValueError("snapshot must carry the title's name")
        return value


class HistoryRecord(SnapshotBody):
    # 0 for films; a series stores the season and episode that were played.
    season: int = Field(default=0, ge=0, le=1000)
    episode: int = Field(default=0, ge=0, le=10000)


class MarkerUpdate(SnapshotBody):
    season: int = Field(default=0, ge=0, le=1000)
    episode: int = Field(default=0, ge=0, le=10000)
    marker: int = Field(default=0, ge=0, le=2_147_483_647)


@router.get("/library")
def list_library(
    scope: Optional[Literal["cinema", "anime"]] = Query(None),
    account: Dict[str, Any] = Depends(current_account),
) -> List[Dict[str, Any]]:
    clause = _scope_slug_sql(scope)
    with connect() as conn:
        rows = conn.execute(
            f"""
            SELECT slug, snapshot, added_at FROM library_items
            WHERE account_id = ?{clause} ORDER BY added_at DESC, rowid DESC
            """,
            (account["id"],),
        ).fetchall()
    return [
        {"slug": row["slug"], "title": parse_snapshot(row["snapshot"]), "addedAt": row["added_at"]}
        for row in rows
    ]


@router.post("/library", dependencies=[Depends(limit_requests("library_write", 90, 60.0))])
def save_to_library(
    body: SnapshotBody, account: Dict[str, Any] = Depends(current_account)
) -> Dict[str, Any]:
    stamp = now()
    with connect() as conn:
        conn.execute(
            """
            INSERT INTO library_items (account_id, slug, snapshot, added_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(account_id, slug) DO UPDATE SET snapshot = excluded.snapshot
            """,
            (account["id"], body.slug, clean_snapshot(body.snapshot), stamp),
        )
    return {"slug": body.slug, "addedAt": stamp}


@router.delete("/library/clear-all", status_code=204)
def clear_all_library(_: Dict[str, Any] = Depends(require_admin)) -> Response:
    """Admin: wipe every account's saved library and custom lists."""
    with connect() as conn:
        conn.execute("DELETE FROM library_items")
        conn.execute("DELETE FROM custom_lists")
    log.info("admin cleared all library items and custom lists")
    return Response(status_code=204)


@router.delete("/history/clear-all", status_code=204)
def clear_all_history(_: Dict[str, Any] = Depends(require_admin)) -> Response:
    """Admin: wipe every account's watch history (markers, rows, and watched episodes)."""
    with connect() as conn:
        conn.execute("DELETE FROM watch_history")
        conn.execute("DELETE FROM watched_episodes")
    log.info("admin cleared all watch history")
    return Response(status_code=204)


@router.delete(
    "/library/me",
    status_code=204,
    dependencies=[Depends(limit_requests("library_write", 90, 60.0))],
)
def clear_my_library(
    scope: Optional[Literal["cinema", "anime"]] = Query(None),
    account: Dict[str, Any] = Depends(current_account),
) -> Response:
    """Clear only the signed-in account's saved library items (optionally scoped to cinema or anime)."""
    clause = _scope_slug_sql(scope)
    with connect() as conn:
        conn.execute(
            f"DELETE FROM library_items WHERE account_id = ?{clause}",
            (account["id"],),
        )
    return Response(status_code=204)


@router.delete(
    "/history/markers/me",
    status_code=204,
    dependencies=[Depends(limit_requests("library_write", 90, 60.0))],
)
def clear_my_markers(
    scope: Optional[Literal["cinema", "anime"]] = Query(None),
    account: Dict[str, Any] = Depends(current_account),
) -> Response:
    """Reset Continue Watching markers to 0 for the signed-in account, keeping history rows."""
    clause = _scope_slug_sql(scope)
    with connect() as conn:
        conn.execute(
            f"UPDATE watch_history SET marker = 0 WHERE account_id = ?{clause}",
            (account["id"],),
        )
    return Response(status_code=204)


@router.delete(
    "/history/me",
    status_code=204,
    dependencies=[Depends(limit_requests("library_write", 90, 60.0))],
)
def clear_my_history(
    scope: Optional[Literal["cinema", "anime"]] = Query(None),
    account: Dict[str, Any] = Depends(current_account),
) -> Response:
    """Clear only the signed-in account's watch history and resume markers."""
    clause = _scope_slug_sql(scope)
    with connect() as conn:
        conn.execute(
            f"DELETE FROM watch_history WHERE account_id = ?{clause}",
            (account["id"],),
        )
    return Response(status_code=204)


@router.delete(
    "/watched/me",
    status_code=204,
    dependencies=[Depends(limit_requests("library_write", 90, 60.0))],
)
def clear_my_watched(
    scope: Optional[Literal["cinema", "anime"]] = Query(None),
    account: Dict[str, Any] = Depends(current_account),
) -> Response:
    """Clear only the signed-in account's watched movies and episodes checkmarks."""
    clause = _scope_slug_sql(scope)
    with connect() as conn:
        conn.execute(
            f"DELETE FROM watched_episodes WHERE account_id = ?{clause}",
            (account["id"],),
        )
    return Response(status_code=204)


@router.delete(
    "/lists/me",
    status_code=204,
    dependencies=[Depends(limit_requests("library_write", 90, 60.0))],
)
def clear_my_lists(
    scope: Optional[Literal["cinema", "anime"]] = Query(None),
    account: Dict[str, Any] = Depends(current_account),
) -> Response:
    """Clear only the signed-in account's custom lists (optionally scoped to cinema or anime)."""
    with connect() as conn:
        if scope in ("cinema", "anime"):
            conn.execute(
                "DELETE FROM custom_lists WHERE account_id = ? AND scope = ?",
                (account["id"], scope),
            )
        else:
            conn.execute("DELETE FROM custom_lists WHERE account_id = ?", (account["id"],))
    return Response(status_code=204)


@router.delete("/library/{slug}", status_code=204, dependencies=[Depends(limit_requests("library_write", 90, 60.0))])
def remove_from_library(slug: str, account: Dict[str, Any] = Depends(current_account)) -> Response:
    slug = validate_slug(slug)
    with connect() as conn:
        # Idempotent: removing something already gone is still a success.
        conn.execute(
            "DELETE FROM library_items WHERE account_id = ? AND slug = ?", (account["id"], slug)
        )
    return Response(status_code=204)


@router.get("/library/{slug}")
def get_library_item(
    slug: str, account: Dict[str, Any] = Depends(current_account)
) -> Dict[str, Any] | None:
    """Return a single saved library item, or null when it is not in the library."""
    slug = validate_slug(slug)
    with connect() as conn:
        row = conn.execute(
            "SELECT slug, snapshot, added_at FROM library_items WHERE account_id = ? AND slug = ?",
            (account["id"], slug),
        ).fetchone()
    if row is None:
        return None
    return {
        "slug": row["slug"],
        "title": parse_snapshot(row["snapshot"]),
        "addedAt": row["added_at"],
    }


@router.delete(
    "/history/{slug}",
    status_code=204,
    dependencies=[Depends(limit_requests("library_write", 90, 60.0))],
)
def remove_from_history(
    slug: str,
    season: int = Query(0, ge=0, le=1000),
    episode: int = Query(0, ge=0, le=10000),
    account: Dict[str, Any] = Depends(current_account),
) -> Response:
    slug = validate_slug(slug)
    with connect() as conn:
        conn.execute(
            "DELETE FROM watch_history WHERE account_id = ? AND slug = ? AND season = ? AND episode = ?",
            (account["id"], slug, season, episode),
        )
    return Response(status_code=204)


@router.get("/history")
def list_history(
    account: Dict[str, Any] = Depends(current_account),
    limit: int = Query(24, ge=1, le=100),
    scope: Optional[Literal["cinema", "anime"]] = Query(None),
) -> List[Dict[str, Any]]:
    clause = _scope_slug_sql(scope)
    with connect() as conn:
        rows = conn.execute(
            f"""
            SELECT slug, season, episode, snapshot, watched_at, marker FROM watch_history
            WHERE account_id = ?{clause} ORDER BY watched_at DESC, rowid DESC LIMIT ?
            """,
            (account["id"], limit),
        ).fetchall()
    return [
        {
            "slug": row["slug"],
            "season": row["season"],
            "episode": row["episode"],
            "title": parse_snapshot(row["snapshot"]),
            "watchedAt": row["watched_at"],
            "marker": row["marker"],
        }
        for row in rows
    ]


@router.get("/history/{slug}")
def get_history_entry(
    slug: str,
    season: int = Query(0, ge=0, le=1000),
    episode: int = Query(0, ge=0, le=10000),
    account: Dict[str, Any] = Depends(current_account),
) -> Dict[str, Any] | None:
    """Return the watch-history entry for one slug/season/episode, including marker."""
    slug = validate_slug(slug)
    with connect() as conn:
        row = conn.execute(
            "SELECT slug, season, episode, snapshot, watched_at, marker FROM watch_history WHERE account_id = ? AND slug = ? AND season = ? AND episode = ?",
            (account["id"], slug, season, episode),
        ).fetchone()
    if row is None:
        return None
    return {
        "slug": row["slug"],
        "season": row["season"],
        "episode": row["episode"],
        "title": parse_snapshot(row["snapshot"]),
        "watchedAt": row["watched_at"],
        "marker": row["marker"],
    }


@router.post("/history", dependencies=[Depends(limit_requests("library_write", 90, 60.0))])
def record_history(
    body: HistoryRecord, account: Dict[str, Any] = Depends(current_account)
) -> Dict[str, Any]:
    stamp = now()
    with connect() as conn:
        conn.execute(
            """
            INSERT INTO watch_history (account_id, slug, season, episode, snapshot, watched_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(account_id, slug, season, episode)
            DO UPDATE SET snapshot = excluded.snapshot, watched_at = excluded.watched_at
            """,
            (
                account["id"],
                body.slug,
                body.season,
                body.episode,
                clean_snapshot(body.snapshot),
                stamp,
            ),
        )
    log.debug(
        "history: account %s played %s s%s e%s",
        account["id"],
        body.slug,
        body.season,
        body.episode,
    )
    return {"slug": body.slug, "season": body.season, "episode": body.episode, "watchedAt": stamp}


@router.post(
    "/history/marker",
    dependencies=[Depends(limit_requests("history_marker", 180, 60.0))],
)
def update_marker(
    body: MarkerUpdate, account: Dict[str, Any] = Depends(current_account)
) -> Dict[str, Any]:
    """Store how many seconds of one slug/season/episode the account has watched.

    Upsert: a new play creates the row if it does not exist yet.
    """
    with connect() as conn:
        conn.execute(
            """
            INSERT INTO watch_history (account_id, slug, season, episode, snapshot, watched_at, marker)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(account_id, slug, season, episode)
            DO UPDATE SET
                marker = excluded.marker,
                snapshot = excluded.snapshot,
                watched_at = CASE
                    WHEN excluded.marker > 0 THEN excluded.watched_at
                    ELSE watch_history.watched_at
                END
            """,
            (
                account["id"],
                body.slug,
                body.season,
                body.episode,
                clean_snapshot(body.snapshot),
                now(),
                body.marker,
            ),
        )
    return {"slug": body.slug, "season": body.season, "episode": body.episode, "marker": body.marker}


@router.delete(
    "/history/marker/{slug}",
    status_code=204,
    dependencies=[Depends(limit_requests("history_marker", 180, 60.0))],
)
def remove_marker(
    slug: str,
    season: int = Query(0, ge=0, le=1000),
    episode: int = Query(0, ge=0, le=10000),
    account: Dict[str, Any] = Depends(current_account),
) -> Response:
    """Clear the resume marker for one slug/season/episode, keeping the history row."""
    slug = validate_slug(slug)
    with connect() as conn:
        conn.execute(
            """
            UPDATE watch_history
            SET marker = 0
            WHERE account_id = ? AND slug = ? AND season = ? AND episode = ?
            """,
            (account["id"], slug, season, episode),
        )
    return Response(status_code=204)


# --------------------------------------------------------------------------- #
# Watched episodes & movies
# --------------------------------------------------------------------------- #


class WatchedRecord(BaseModel):
    slug: str = Field(min_length=1, max_length=200)
    season: int = Field(default=0, ge=0, le=1000)
    episode: int = Field(default=0, ge=0, le=10000)
    durationMinutes: int = Field(default=0, ge=0, le=2000)

    @field_validator("slug")
    @classmethod
    def slug_ok(cls, value: str) -> str:
        return validate_slug(value)


class WatchedSeasonBody(BaseModel):
    slug: str = Field(min_length=1, max_length=200)
    season: int = Field(ge=1, le=1000)
    episodes: List[int] = Field(min_length=1, max_length=500)
    watched: bool = True
    durationMinutes: int = Field(default=0, ge=0, le=2000)

    @field_validator("slug")
    @classmethod
    def slug_ok(cls, value: str) -> str:
        return validate_slug(value)

    @field_validator("episodes")
    @classmethod
    def episodes_ok(cls, value: List[int]) -> List[int]:
        deduped: List[int] = []
        seen: set[int] = set()
        for ep in value:
            if isinstance(ep, bool) or not isinstance(ep, int) or ep < 1 or ep > 10000:
                raise ValueError("episode numbers must be integers between 1 and 10000")
            if ep not in seen:
                seen.add(ep)
                deduped.append(ep)
        if not deduped:
            raise ValueError("at least one valid episode number is required")
        return deduped


@router.get("/watched")
def list_watched(
    slug: Optional[str] = Query(None, max_length=200),
    account: Dict[str, Any] = Depends(current_account),
) -> List[Dict[str, Any]]:
    with connect() as conn:
        if slug:
            clean_slug = validate_slug(slug)
            rows = conn.execute(
                """
                SELECT slug, season, episode, duration_minutes, watched_at
                FROM watched_episodes
                WHERE account_id = ? AND slug = ?
                ORDER BY watched_at DESC, season ASC, episode ASC
                """,
                (account["id"], clean_slug),
            ).fetchall()
        else:
            rows = conn.execute(
                """
                SELECT slug, season, episode, duration_minutes, watched_at
                FROM watched_episodes
                WHERE account_id = ?
                ORDER BY watched_at DESC, season ASC, episode ASC
                """,
                (account["id"],),
            ).fetchall()
    return [
        {
            "slug": row["slug"],
            "season": row["season"],
            "episode": row["episode"],
            "durationMinutes": row["duration_minutes"],
            "watchedAt": row["watched_at"],
        }
        for row in rows
    ]


@router.post("/watched", dependencies=[Depends(limit_requests("library_write", 90, 60.0))])
def mark_watched(
    body: WatchedRecord, account: Dict[str, Any] = Depends(current_account)
) -> Dict[str, Any]:
    stamp = now()
    with connect() as conn:
        conn.execute(
            """
            INSERT INTO watched_episodes (account_id, slug, season, episode, duration_minutes, watched_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(account_id, slug, season, episode)
            DO UPDATE SET
                watched_at = excluded.watched_at,
                duration_minutes = CASE
                    WHEN excluded.duration_minutes > 0 THEN excluded.duration_minutes
                    ELSE watched_episodes.duration_minutes
                END
            """,
            (
                account["id"],
                body.slug,
                body.season,
                body.episode,
                body.durationMinutes,
                stamp,
            ),
        )
        row = conn.execute(
            """
            SELECT duration_minutes FROM watched_episodes
            WHERE account_id = ? AND slug = ? AND season = ? AND episode = ?
            """,
            (account["id"], body.slug, body.season, body.episode),
        ).fetchone()
    return {
        "slug": body.slug,
        "season": body.season,
        "episode": body.episode,
        "durationMinutes": int(row["duration_minutes"]) if row else body.durationMinutes,
        "watchedAt": stamp,
    }


@router.delete(
    "/watched/{slug}/{season}/{episode}",
    status_code=204,
    dependencies=[Depends(limit_requests("library_write", 90, 60.0))],
)
def unmark_watched(
    slug: str,
    season: int,
    episode: int,
    account: Dict[str, Any] = Depends(current_account),
) -> Response:
    slug = validate_slug(slug)
    if season < 0 or season > 1000 or episode < 0 or episode > 10000:
        raise HTTPException(status_code=400, detail="Invalid season or episode number")
    with connect() as conn:
        conn.execute(
            """
            DELETE FROM watched_episodes
            WHERE account_id = ? AND slug = ? AND season = ? AND episode = ?
            """,
            (account["id"], slug, season, episode),
        )
    return Response(status_code=204)


@router.post(
    "/watched/season",
    dependencies=[Depends(limit_requests("library_write", 90, 60.0))],
)
def set_season_watched(
    body: WatchedSeasonBody, account: Dict[str, Any] = Depends(current_account)
) -> Dict[str, Any]:
    stamp = now()
    with connect() as conn:
        if body.watched:
            conn.executemany(
                """
                INSERT INTO watched_episodes (account_id, slug, season, episode, duration_minutes, watched_at)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(account_id, slug, season, episode)
                DO UPDATE SET
                    watched_at = excluded.watched_at,
                    duration_minutes = CASE
                        WHEN excluded.duration_minutes > 0 THEN excluded.duration_minutes
                        ELSE watched_episodes.duration_minutes
                    END
                """,
                [
                    (account["id"], body.slug, body.season, ep, body.durationMinutes, stamp)
                    for ep in body.episodes
                ],
            )
        else:
            conn.executemany(
                """
                DELETE FROM watched_episodes
                WHERE account_id = ? AND slug = ? AND season = ? AND episode = ?
                """,
                [(account["id"], body.slug, body.season, ep) for ep in body.episodes],
            )
    return {
        "slug": body.slug,
        "season": body.season,
        "watched": body.watched,
        "count": len(body.episodes),
    }


# --------------------------------------------------------------------------- #
# Custom lists per profile
# --------------------------------------------------------------------------- #


class CustomListCreate(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    description: str = Field(default="", max_length=300)
    scope: Literal["cinema", "anime"] = "cinema"

    @field_validator("name")
    @classmethod
    def clean_name(cls, value: str) -> str:
        cleaned = _clean_text(value, 80)
        if not cleaned:
            raise ValueError("list name cannot be empty")
        return cleaned

    @field_validator("description")
    @classmethod
    def clean_description(cls, value: str) -> str:
        return _clean_text(value, 300)


class CustomListUpdate(BaseModel):
    name: Optional[str] = Field(default=None, min_length=1, max_length=80)
    description: Optional[str] = Field(default=None, max_length=300)

    @field_validator("name")
    @classmethod
    def clean_name(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return None
        cleaned = _clean_text(value, 80)
        if not cleaned:
            raise ValueError("list name cannot be empty")
        return cleaned

    @field_validator("description")
    @classmethod
    def clean_description(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return None
        return _clean_text(value, 300)


@router.get("/lists")
def get_custom_lists(
    scope: Optional[Literal["cinema", "anime"]] = Query(None),
    account: Dict[str, Any] = Depends(current_account),
) -> List[Dict[str, Any]]:
    with connect() as conn:
        if scope in ("cinema", "anime"):
            lists = conn.execute(
                """
                SELECT id, name, description, scope, created_at, updated_at
                FROM custom_lists
                WHERE account_id = ? AND scope = ?
                ORDER BY updated_at DESC, id DESC
                """,
                (account["id"], scope),
            ).fetchall()
        else:
            lists = conn.execute(
                """
                SELECT id, name, description, scope, created_at, updated_at
                FROM custom_lists
                WHERE account_id = ?
                ORDER BY updated_at DESC, id DESC
                """,
                (account["id"],),
            ).fetchall()
        if not lists:
            return []
        list_ids = [int(row["id"]) for row in lists]
        placeholders = ",".join("?" for _ in list_ids)
        items_rows = conn.execute(
            f"""
            SELECT list_id, slug, snapshot, added_at
            FROM custom_list_items
            WHERE list_id IN ({placeholders})
            ORDER BY added_at DESC, rowid DESC
            """,
            list_ids,
        ).fetchall()

    items_by_list: Dict[int, List[Dict[str, Any]]] = {lid: [] for lid in list_ids}
    for row in items_rows:
        slug_str = str(row["slug"])
        if not _slug_matches_scope(slug_str, scope):
            continue
        lid = int(row["list_id"])
        items_by_list.setdefault(lid, []).append(
            {
                "slug": slug_str,
                "title": parse_snapshot(row["snapshot"]),
                "addedAt": row["added_at"],
            }
        )

    return [
        {
            "id": int(row["id"]),
            "name": row["name"],
            "description": row["description"],
            "scope": row["scope"] if row["scope"] in ("cinema", "anime") else "cinema",
            "createdAt": row["created_at"],
            "updatedAt": row["updated_at"],
            "items": items_by_list.get(int(row["id"]), []),
        }
        for row in lists
    ]


@router.post(
    "/lists",
    status_code=201,
    dependencies=[Depends(limit_requests("library_write", 90, 60.0))],
)
def create_custom_list(
    body: CustomListCreate, account: Dict[str, Any] = Depends(current_account)
) -> Dict[str, Any]:
    stamp = now()
    with connect() as conn:
        count = int(
            conn.execute(
                "SELECT COUNT(*) AS n FROM custom_lists WHERE account_id = ?",
                (account["id"],),
            ).fetchone()["n"]
        )
        if count >= MAX_LISTS_PER_ACCOUNT:
            raise HTTPException(
                status_code=400, detail="Maximum number of custom lists reached"
            )
        cur = conn.execute(
            """
            INSERT INTO custom_lists (account_id, name, description, scope, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (account["id"], body.name, body.description, body.scope, stamp, stamp),
        )
        list_id = int(cur.lastrowid or 0)
    return {
        "id": list_id,
        "name": body.name,
        "description": body.description,
        "scope": body.scope,
        "createdAt": stamp,
        "updatedAt": stamp,
        "items": [],
    }


@router.patch(
    "/lists/{list_id}",
    dependencies=[Depends(limit_requests("library_write", 90, 60.0))],
)
def update_custom_list(
    list_id: int,
    body: CustomListUpdate,
    account: Dict[str, Any] = Depends(current_account),
) -> Dict[str, Any]:
    stamp = now()
    with connect() as conn:
        row = conn.execute(
            """
            SELECT id, name, description, scope, created_at
            FROM custom_lists
            WHERE id = ? AND account_id = ?
            """,
            (list_id, account["id"]),
        ).fetchone()
        if row is None:
            raise HTTPException(status_code=404, detail="List not found")
        new_name = body.name if body.name is not None else row["name"]
        new_desc = body.description if body.description is not None else row["description"]
        conn.execute(
            """
            UPDATE custom_lists
            SET name = ?, description = ?, updated_at = ?
            WHERE id = ? AND account_id = ?
            """,
            (new_name, new_desc, stamp, list_id, account["id"]),
        )
        items_rows = conn.execute(
            """
            SELECT slug, snapshot, added_at
            FROM custom_list_items
            WHERE list_id = ?
            ORDER BY added_at DESC, rowid DESC
            """,
            (list_id,),
        ).fetchall()
    return {
        "id": int(row["id"]),
        "name": new_name,
        "description": new_desc,
        "scope": row["scope"] if row["scope"] in ("cinema", "anime") else "cinema",
        "createdAt": row["created_at"],
        "updatedAt": stamp,
        "items": [
            {
                "slug": ir["slug"],
                "title": parse_snapshot(ir["snapshot"]),
                "addedAt": ir["added_at"],
            }
            for ir in items_rows
        ],
    }


@router.delete(
    "/lists/{list_id}",
    status_code=204,
    dependencies=[Depends(limit_requests("library_write", 90, 60.0))],
)
def delete_custom_list(
    list_id: int, account: Dict[str, Any] = Depends(current_account)
) -> Response:
    with connect() as conn:
        conn.execute(
            "DELETE FROM custom_lists WHERE id = ? AND account_id = ?",
            (list_id, account["id"]),
        )
    return Response(status_code=204)


@router.post(
    "/lists/{list_id}/items",
    dependencies=[Depends(limit_requests("library_write", 90, 60.0))],
)
def add_custom_list_item(
    list_id: int,
    body: SnapshotBody,
    account: Dict[str, Any] = Depends(current_account),
) -> Dict[str, Any]:
    stamp = now()
    with connect() as conn:
        owner = conn.execute(
            "SELECT id FROM custom_lists WHERE id = ? AND account_id = ?",
            (list_id, account["id"]),
        ).fetchone()
        if owner is None:
            raise HTTPException(status_code=404, detail="List not found")
        existing = conn.execute(
            "SELECT 1 FROM custom_list_items WHERE list_id = ? AND slug = ?",
            (list_id, body.slug),
        ).fetchone()
        if existing is None:
            count = int(
                conn.execute(
                    "SELECT COUNT(*) AS n FROM custom_list_items WHERE list_id = ?",
                    (list_id,),
                ).fetchone()["n"]
            )
            if count >= MAX_ITEMS_PER_LIST:
                raise HTTPException(status_code=400, detail="List item limit reached")
        conn.execute(
            """
            INSERT INTO custom_list_items (list_id, slug, snapshot, added_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(list_id, slug) DO UPDATE SET snapshot = excluded.snapshot
            """,
            (list_id, body.slug, clean_snapshot(body.snapshot), stamp),
        )
        conn.execute(
            "UPDATE custom_lists SET updated_at = ? WHERE id = ? AND account_id = ?",
            (stamp, list_id, account["id"]),
        )
    return {"listId": list_id, "slug": body.slug, "addedAt": stamp}


@router.delete(
    "/lists/{list_id}/items/{slug}",
    status_code=204,
    dependencies=[Depends(limit_requests("library_write", 90, 60.0))],
)
def remove_custom_list_item(
    list_id: int,
    slug: str,
    account: Dict[str, Any] = Depends(current_account),
) -> Response:
    slug = validate_slug(slug)
    with connect() as conn:
        owner = conn.execute(
            "SELECT id FROM custom_lists WHERE id = ? AND account_id = ?",
            (list_id, account["id"]),
        ).fetchone()
        if owner is None:
            raise HTTPException(status_code=404, detail="List not found")
        conn.execute(
            "DELETE FROM custom_list_items WHERE list_id = ? AND slug = ?",
            (list_id, slug),
        )
        conn.execute(
            "UPDATE custom_lists SET updated_at = ? WHERE id = ? AND account_id = ?",
            (now(), list_id, account["id"]),
        )
    return Response(status_code=204)


# --------------------------------------------------------------------------- #
# Per-profile stats
# --------------------------------------------------------------------------- #


@router.get("/profile/stats")
def get_profile_stats(
    scope: Optional[Literal["cinema", "anime"]] = Query(None),
    account: Dict[str, Any] = Depends(current_account),
) -> Dict[str, Any]:
    clause = _scope_slug_sql(scope)
    with connect() as conn:
        saved_rows = conn.execute(
            f"SELECT slug, snapshot FROM library_items WHERE account_id = ?{clause}",
            (account["id"],),
        ).fetchall()
        if scope in ("cinema", "anime"):
            lists_count = int(
                conn.execute(
                    "SELECT COUNT(*) AS n FROM custom_lists WHERE account_id = ? AND scope = ?",
                    (account["id"], scope),
                ).fetchone()["n"]
            )
        else:
            lists_count = int(
                conn.execute(
                    "SELECT COUNT(*) AS n FROM custom_lists WHERE account_id = ?",
                    (account["id"],),
                ).fetchone()["n"]
            )
        history_rows = conn.execute(
            f"SELECT slug, season, episode, snapshot, marker FROM watch_history WHERE account_id = ?{clause}",
            (account["id"],),
        ).fetchall()
        watched_rows = conn.execute(
            f"SELECT slug, season, episode, duration_minutes FROM watched_episodes WHERE account_id = ?{clause}",
            (account["id"],),
        ).fetchall()

    saved_count = len(saved_rows)
    in_progress_count = sum(1 for row in history_rows if int(row["marker"] or 0) > 0)
    titles_started = len({row["slug"] for row in history_rows})

    movies_watched = sum(
        1 for row in watched_rows if int(row["season"]) == 0 and int(row["episode"]) == 0
    )
    episodes_watched = sum(1 for row in watched_rows if int(row["season"]) > 0)
    series_watched = len({row["slug"] for row in watched_rows if int(row["season"]) > 0})

    default_ep_min = 24 if scope == "anime" else 42
    total_seconds = sum(max(0, int(row["marker"] or 0)) for row in history_rows)
    for row in watched_rows:
        dur = int(row["duration_minutes"] or 0)
        if dur > 0:
            total_seconds += dur * 60
        elif int(row["season"]) == 0:
            total_seconds += 95 * 60
        else:
            total_seconds += default_ep_min * 60

    genre_counts: Dict[str, int] = {}
    seen_slugs: set[str] = set()
    for row in (*history_rows, *saved_rows):
        slug = str(row["slug"])
        if slug in seen_slugs:
            continue
        seen_slugs.add(slug)
        snap = parse_snapshot(row["snapshot"])
        for g in snap.get("genres") or []:
            g_str = str(g).strip()
            if g_str:
                genre_counts[g_str] = genre_counts.get(g_str, 0) + 1

    top_genres = [
        {"genre": g, "count": c}
        for g, c in sorted(genre_counts.items(), key=lambda kv: (-kv[1], kv[0]))[:6]
    ]

    return {
        "totalWatchedSeconds": total_seconds,
        "totalWatchedHours": round(total_seconds / 3600.0, 1),
        "moviesWatched": movies_watched,
        "seriesWatched": series_watched,
        "episodesWatched": episodes_watched,
        "titlesStarted": titles_started,
        "inProgressCount": in_progress_count,
        "savedCount": saved_count,
        "listsCount": lists_count,
        "topGenres": top_genres,
    }
