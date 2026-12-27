"""Unit tests for watched tracking, custom lists, profile stats, person detail, and upcoming releases."""

from __future__ import annotations

import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

import auth
import db
import library
import main


def _sample_snapshot(
    tmdb_id: int,
    slug: str,
    name: str,
    media_type: str = "movie",
    genres: list[str] | None = None,
    runtime: int = 120,
) -> dict:
    return {
        "id": tmdb_id,
        "slug": slug,
        "name": name,
        "type": media_type,
        "year": 2024,
        "score": 8.0,
        "posterUrl": "https://image.tmdb.org/t/p/w500/poster.jpg",
        "backdropUrl": "https://image.tmdb.org/t/p/original/backdrop.jpg",
        "genres": genres if genres is not None else ["Sci-Fi", "Drama"],
        "runtime": runtime,
    }


class TestLibraryAndPerson(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory()
        self._orig_db_path = db.DB_PATH
        db.DB_PATH = Path(self._tmpdir.name) / "test.db"
        db.init_db()
        main._cache.clear()
        self.client = TestClient(main.app)

        with db.connect() as conn:
            cur_a = conn.execute(
                "INSERT INTO accounts (name, password_hash, role, color, created_at) VALUES (?, ?, ?, ?, ?)",
                ("alice", auth.hash_password("pass-alice-123"), "admin", "#6366f1", db.now()),
            )
            self.alice_id = int(cur_a.lastrowid or 0)
            cur_b = conn.execute(
                "INSERT INTO accounts (name, password_hash, role, color, created_at) VALUES (?, ?, ?, ?, ?)",
                ("bob", auth.hash_password("pass-bob-123"), "member", "#10b981", db.now()),
            )
            self.bob_id = int(cur_b.lastrowid or 0)

        self.alice_token = auth.create_session(self.alice_id)
        self.bob_token = auth.create_session(self.bob_id)
        self.alice_headers = {"Authorization": f"Bearer {self.alice_token}"}
        self.bob_headers = {"Authorization": f"Bearer {self.bob_token}"}

    def tearDown(self) -> None:
        db.DB_PATH = self._orig_db_path
        self._tmpdir.cleanup()

    def test_watched_crud_season_bulk_and_isolation(self) -> None:
        # Mark movie and episode for Alice
        r1 = self.client.post(
            "/watched",
            headers=self.alice_headers,
            json={"slug": "550-movie-fight-club", "season": 0, "episode": 0, "durationMinutes": 139},
        )
        self.assertEqual(r1.status_code, 200)
        self.assertEqual(r1.json()["durationMinutes"], 139)

        r_bulk = self.client.post(
            "/watched/season",
            headers=self.alice_headers,
            json={
                "slug": "1396-tv-breaking-bad",
                "season": 1,
                "episodes": [1, 2, 3, 2],
                "watched": True,
                "durationMinutes": 47,
            },
        )
        self.assertEqual(r_bulk.status_code, 200)
        self.assertEqual(r_bulk.json()["count"], 3)

        # Bob cannot see Alice's watched entries or delete them
        bob_list = self.client.get("/watched", headers=self.bob_headers)
        self.assertEqual(bob_list.status_code, 200)
        self.assertEqual(bob_list.json(), [])

        self.client.delete("/watched/1396-tv-breaking-bad/1/1", headers=self.bob_headers)
        alice_tv = self.client.get(
            "/watched?slug=1396-tv-breaking-bad", headers=self.alice_headers
        )
        self.assertEqual(len(alice_tv.json()), 3)

        # Alice unmarks one episode, then bulk-unmarks season
        del_r = self.client.delete(
            "/watched/1396-tv-breaking-bad/1/2", headers=self.alice_headers
        )
        self.assertEqual(del_r.status_code, 204)
        alice_tv2 = self.client.get(
            "/watched?slug=1396-tv-breaking-bad", headers=self.alice_headers
        )
        self.assertEqual([x["episode"] for x in alice_tv2.json()], [1, 3])

        unmark_bulk = self.client.post(
            "/watched/season",
            headers=self.alice_headers,
            json={
                "slug": "1396-tv-breaking-bad",
                "season": 1,
                "episodes": [1, 2, 3],
                "watched": False,
            },
        )
        self.assertEqual(unmark_bulk.status_code, 200)
        alice_tv3 = self.client.get(
            "/watched?slug=1396-tv-breaking-bad", headers=self.alice_headers
        )
        self.assertEqual(alice_tv3.json(), [])

        # Admin clear-all clears watched_episodes too
        clear_r = self.client.delete("/history/clear-all", headers=self.alice_headers)
        self.assertEqual(clear_r.status_code, 204)
        self.assertEqual(self.client.get("/watched", headers=self.alice_headers).json(), [])

    def test_custom_lists_crud_sanitization_limits_and_idor(self) -> None:
        create_r = self.client.post(
            "/lists",
            headers=self.alice_headers,
            json={"name": "  Sci-Fi <script> ", "description": "Best <b>space</b> films"},
        )
        self.assertEqual(create_r.status_code, 201)
        created = create_r.json()
        self.assertNotIn("<", created["name"])
        self.assertNotIn(">", created["description"])
        list_id = created["id"]

        snap = _sample_snapshot(603, "603-movie-the-matrix", "The Matrix")
        add_r = self.client.post(
            f"/lists/{list_id}/items",
            headers=self.alice_headers,
            json={"slug": snap["slug"], "snapshot": snap},
        )
        self.assertEqual(add_r.status_code, 200)

        # Bob cannot PATCH, add items, remove items, or delete Alice's list
        self.assertEqual(
            self.client.patch(
                f"/lists/{list_id}", headers=self.bob_headers, json={"name": "Hacked"}
            ).status_code,
            404,
        )
        self.assertEqual(
            self.client.post(
                f"/lists/{list_id}/items",
                headers=self.bob_headers,
                json={"slug": snap["slug"], "snapshot": snap},
            ).status_code,
            404,
        )
        self.assertEqual(
            self.client.delete(
                f"/lists/{list_id}/items/{snap['slug']}", headers=self.bob_headers
            ).status_code,
            404,
        )
        self.client.delete(f"/lists/{list_id}", headers=self.bob_headers)

        # Alice still has her list and item untouched
        alice_lists = self.client.get("/lists", headers=self.alice_headers).json()
        self.assertEqual(len(alice_lists), 1)
        self.assertEqual(len(alice_lists[0]["items"]), 1)

        # Rename & remove item
        patch_r = self.client.patch(
            f"/lists/{list_id}",
            headers=self.alice_headers,
            json={"name": "Weekend Picks"},
        )
        self.assertEqual(patch_r.status_code, 200)
        self.assertEqual(patch_r.json()["name"], "Weekend Picks")

        rm_r = self.client.delete(
            f"/lists/{list_id}/items/{snap['slug']}", headers=self.alice_headers
        )
        self.assertEqual(rm_r.status_code, 204)
        self.assertEqual(self.client.get("/lists", headers=self.alice_headers).json()[0]["items"], [])

        # Enforce max lists per account
        for idx in range(library.MAX_LISTS_PER_ACCOUNT - 1):
            r = self.client.post(
                "/lists", headers=self.alice_headers, json={"name": f"List {idx}"}
            )
            self.assertEqual(r.status_code, 201)
        overflow = self.client.post(
            "/lists", headers=self.alice_headers, json={"name": "Too many"}
        )
        self.assertEqual(overflow.status_code, 400)

        # Delete list cascades items cleanly
        self.assertEqual(
            self.client.delete(f"/lists/{list_id}", headers=self.alice_headers).status_code,
            204,
        )

    def test_profile_stats_scoped_to_account(self) -> None:
        m_snap = _sample_snapshot(550, "550-movie-fight-club", "Fight Club", "movie", ["Drama", "Thriller"], 139)
        t_snap = _sample_snapshot(1396, "1396-tv-breaking-bad", "Breaking Bad", "tv", ["Drama", "Crime"], 47)

        self.client.post(
            "/library", headers=self.alice_headers, json={"slug": m_snap["slug"], "snapshot": m_snap}
        )
        self.client.post("/lists", headers=self.alice_headers, json={"name": "Favorites"})
        self.client.post(
            "/history/marker",
            headers=self.alice_headers,
            json={"slug": t_snap["slug"], "snapshot": t_snap, "season": 1, "episode": 2, "marker": 600},
        )
        self.client.post(
            "/watched",
            headers=self.alice_headers,
            json={"slug": m_snap["slug"], "season": 0, "episode": 0, "durationMinutes": 139},
        )
        self.client.post(
            "/watched",
            headers=self.alice_headers,
            json={"slug": t_snap["slug"], "season": 1, "episode": 1, "durationMinutes": 47},
        )

        stats_a = self.client.get("/profile/stats", headers=self.alice_headers).json()
        self.assertEqual(stats_a["savedCount"], 1)
        self.assertEqual(stats_a["listsCount"], 1)
        self.assertEqual(stats_a["moviesWatched"], 1)
        self.assertEqual(stats_a["episodesWatched"], 1)
        self.assertEqual(stats_a["seriesWatched"], 1)
        self.assertEqual(stats_a["inProgressCount"], 1)
        # 600s marker + (139 + 47) * 60 = 11760s = 3.3h
        self.assertEqual(stats_a["totalWatchedSeconds"], 600 + (139 + 47) * 60)
        self.assertEqual(stats_a["totalWatchedHours"], 3.3)
        self.assertEqual(stats_a["topGenres"][0], {"genre": "Drama", "count": 2})

        # Bob's stats remain completely empty
        stats_b = self.client.get("/profile/stats", headers=self.bob_headers).json()
        self.assertEqual(stats_b["savedCount"], 0)
        self.assertEqual(stats_b["totalWatchedSeconds"], 0)

    def test_detail_credits_and_person_endpoint_with_bio_fallback(self) -> None:
        movie_payload = {
            "id": 27205,
            "title": "Inception",
            "release_date": "2010-07-16",
            "vote_average": 8.4,
            "overview": "Dream heist.",
            "runtime": 148,
            "status": "Released",
            "genres": [{"id": 28, "name": "Action"}],
            "credits": {
                "cast": [
                    {"id": 6193, "name": "Leonardo DiCaprio", "character": "Cobb", "profile_path": "/leo.jpg"}
                ],
                "crew": [
                    {"id": 525, "name": "Christopher Nolan", "job": "Director", "profile_path": "/nolan.jpg"},
                    {"id": 999, "name": "Hans Zimmer", "job": "Original Music Composer", "profile_path": None},
                ],
            },
            "videos": {"results": []},
        }
        detail = main.detail_from_tmdb(movie_payload, "movie", lang="en")
        self.assertEqual(detail["cast"], ["Leonardo DiCaprio"])
        self.assertEqual(detail["castPeople"][0]["id"], 6193)
        self.assertEqual(detail["directors"][0]["id"], 525)
        self.assertEqual(detail["directors"][0]["name"], "Christopher Nolan")

        tv_payload = {
            "id": 1396,
            "name": "Breaking Bad",
            "first_air_date": "2008-01-20",
            "vote_average": 8.9,
            "overview": "Chemistry.",
            "created_by": [{"id": 66633, "name": "Vince Gilligan", "profile_path": "/vg.jpg"}],
            "credits": {"cast": [{"id": 17419, "name": "Bryan Cranston", "character": "Walter White"}], "crew": []},
            "seasons": [],
            "videos": {"results": []},
        }
        tv_detail = main.detail_from_tmdb(tv_payload, "tv", lang="en")
        self.assertEqual(tv_detail["directors"][0]["id"], 66633)
        self.assertEqual(tv_detail["directors"][0]["job"], "Creator")

        def fake_tmdb(path: str, params: dict | None = None) -> dict:
            if path == "/person/525" and (params or {}).get("language") == "it-IT":
                return {
                    "id": 525,
                    "name": "Christopher Nolan",
                    "biography": "",
                    "birthday": "1970-07-30",
                    "place_of_birth": "London, UK",
                    "known_for_department": "Directing",
                    "profile_path": "/nolan.jpg",
                    "combined_credits": {
                        "cast": [
                            {
                                "id": 27205,
                                "media_type": "movie",
                                "title": "Inception",
                                "release_date": "2010-07-16",
                                "poster_path": "/inc.jpg",
                                "popularity": 90.0,
                                "character": "Cameo",
                            }
                        ],
                        "crew": [
                            {
                                "id": 27205,
                                "media_type": "movie",
                                "title": "Inception",
                                "release_date": "2010-07-16",
                                "poster_path": "/inc.jpg",
                                "popularity": 90.0,
                                "job": "Director",
                                "department": "Directing",
                            },
                            {
                                "id": 157336,
                                "media_type": "movie",
                                "title": "Interstellar",
                                "release_date": "2014-11-05",
                                "poster_path": "/int.jpg",
                                "popularity": 110.0,
                                "job": "Director",
                                "department": "Directing",
                            },
                        ],
                    },
                }
            if path == "/person/525" and (params or {}).get("language") == "en-US":
                return {"id": 525, "biography": "British-American filmmaker."}
            raise AssertionError(f"Unexpected TMDB call: {path} {params}")

        with patch("main.tmdb_get", side_effect=fake_tmdb):
            res = self.client.get("/person/525?lang=it")
        self.assertEqual(res.status_code, 200)
        body = res.json()
        self.assertEqual(body["biography"], "British-American filmmaker.")
        # Deduplicated: Inception appears once with both acting & directing
        self.assertEqual(len(body["credits"]), 2)
        self.assertEqual(body["credits"][0]["id"], 157336)
        self.assertEqual(body["credits"][1]["id"], 27205)
        self.assertIn("acting", body["credits"][1]["departments"])
        self.assertIn("directing", body["credits"][1]["departments"])

        self.assertEqual(self.client.get("/person/0?lang=it").status_code, 422)

    def test_upcoming_releases_filters_and_sorts(self) -> None:
        today = datetime.now(timezone.utc).date()
        in_2 = (today + timedelta(days=2)).isoformat()
        in_5 = (today + timedelta(days=5)).isoformat()
        past = (today - timedelta(days=3)).isoformat()

        tv_future = _sample_snapshot(101, "101-tv-future-show", "Future Show", "tv")
        tv_done = _sample_snapshot(102, "102-tv-done-show", "Done Show", "tv")
        movie_future = _sample_snapshot(201, "201-movie-next-film", "Next Film", "movie")
        tv_fail = _sample_snapshot(301, "301-tv-fail-show", "Fail Show", "tv")

        for snap in (tv_future, tv_done, movie_future, tv_fail):
            self.client.post(
                "/library",
                headers=self.alice_headers,
                json={"slug": snap["slug"], "snapshot": snap},
            )

        def fake_tmdb(path: str, params: dict | None = None) -> dict:
            if path == "/tv/101":
                return {
                    "id": 101,
                    "name": "Future Show",
                    "poster_path": "/p1.jpg",
                    "status": "Returning Series",
                    "next_episode_to_air": {
                        "air_date": in_5,
                        "season_number": 2,
                        "episode_number": 4,
                        "name": "Horizon",
                    },
                }
            if path == "/tv/102":
                return {
                    "id": 102,
                    "name": "Done Show",
                    "poster_path": "/p2.jpg",
                    "next_episode_to_air": {"air_date": past, "season_number": 1, "episode_number": 1},
                }
            if path == "/movie/201":
                return {
                    "id": 201,
                    "title": "Next Film",
                    "poster_path": "/p3.jpg",
                    "release_date": in_2,
                    "status": "Post Production",
                }
            raise RuntimeError("Upstream timeout")

        with patch.object(main, "TMDB_API_KEY", "test-key"), patch(
            "main.tmdb_get", side_effect=fake_tmdb
        ):
            res = self.client.get("/upcoming?lang=en", headers=self.alice_headers)

        self.assertEqual(res.status_code, 200)
        items = res.json()
        self.assertEqual([i["name"] for i in items], ["Next Film", "Future Show"])
        self.assertEqual(items[0]["daysUntil"], 2)
        self.assertEqual(items[1]["daysUntil"], 5)
        self.assertEqual(items[1]["season"], 2)
        self.assertEqual(items[1]["episode"], 4)

    def test_user_self_clear_endpoints_are_isolated_per_account(self) -> None:
        m_snap = _sample_snapshot(550, "550-movie-fight-club", "Fight Club", "movie")
        t_snap = _sample_snapshot(1396, "1396-tv-breaking-bad", "Breaking Bad", "tv")

        for headers in (self.alice_headers, self.bob_headers):
            self.client.post(
                "/library", headers=headers, json={"slug": m_snap["slug"], "snapshot": m_snap}
            )
            self.client.post("/lists", headers=headers, json={"name": "Weekend"})
            self.client.post(
                "/history/marker",
                headers=headers,
                json={"slug": t_snap["slug"], "snapshot": t_snap, "season": 1, "episode": 1, "marker": 420},
            )
            self.client.post(
                "/watched",
                headers=headers,
                json={"slug": m_snap["slug"], "season": 0, "episode": 0, "durationMinutes": 139},
            )

        # 1. Clear markers only: keeps history row, sets marker to 0, Bob untouched
        self.assertEqual(
            self.client.delete("/history/markers/me", headers=self.alice_headers).status_code, 204
        )
        alice_hist = self.client.get("/history", headers=self.alice_headers).json()
        self.assertEqual(len(alice_hist), 1)
        self.assertEqual(alice_hist[0]["marker"], 0)
        self.assertEqual(self.client.get("/history", headers=self.bob_headers).json()[0]["marker"], 420)

        # 2. Clear history, watched, library, lists for Alice -> Bob completely untouched
        for path in ("/history/me", "/watched/me", "/library/me", "/lists/me"):
            self.assertEqual(
                self.client.delete(path, headers=self.alice_headers).status_code, 204
            )

        self.assertEqual(self.client.get("/history", headers=self.alice_headers).json(), [])
        self.assertEqual(self.client.get("/watched", headers=self.alice_headers).json(), [])
        self.assertEqual(self.client.get("/library", headers=self.alice_headers).json(), [])
        self.assertEqual(self.client.get("/lists", headers=self.alice_headers).json(), [])

        self.assertEqual(len(self.client.get("/history", headers=self.bob_headers).json()), 1)
        self.assertEqual(len(self.client.get("/watched", headers=self.bob_headers).json()), 1)
        self.assertEqual(len(self.client.get("/library", headers=self.bob_headers).json()), 1)
        self.assertEqual(len(self.client.get("/lists", headers=self.bob_headers).json()), 1)

    def test_update_marker_refreshes_watched_at_only_when_positive(self) -> None:
        m1 = _sample_snapshot(550, "550-movie-fight-club", "Fight Club", "movie", runtime=139)
        m2 = _sample_snapshot(603, "603-movie-the-matrix", "The Matrix", "movie", runtime=136)

        with patch("library.now", return_value=1000):
            self.client.post(
                "/history/marker",
                headers=self.alice_headers,
                json={"slug": m1["slug"], "snapshot": m1, "season": 0, "episode": 0, "marker": 120},
            )
        with patch("library.now", return_value=2000):
            self.client.post(
                "/history/marker",
                headers=self.alice_headers,
                json={"slug": m2["slug"], "snapshot": m2, "season": 0, "episode": 0, "marker": 240},
            )

        hist_before = self.client.get("/history", headers=self.alice_headers).json()
        self.assertEqual([h["slug"] for h in hist_before], [m2["slug"], m1["slug"]])

        # Resuming m1 with a positive marker bumps it back to the top of Continue Watching
        with patch("library.now", return_value=3000):
            self.client.post(
                "/history/marker",
                headers=self.alice_headers,
                json={"slug": m1["slug"], "snapshot": m1, "season": 0, "episode": 0, "marker": 600},
            )
        hist_after = self.client.get("/history", headers=self.alice_headers).json()
        self.assertEqual([h["slug"] for h in hist_after], [m1["slug"], m2["slug"]])
        self.assertEqual(hist_after[0]["watchedAt"], 3000)

        # Completing/clearing m2 (marker=0) keeps its original watchedAt instead of bumping it
        with patch("library.now", return_value=4000):
            self.client.post(
                "/history/marker",
                headers=self.alice_headers,
                json={"slug": m2["slug"], "snapshot": m2, "season": 0, "episode": 0, "marker": 0},
            )
        hist_final = self.client.get("/history", headers=self.alice_headers).json()
        self.assertEqual([h["slug"] for h in hist_final], [m1["slug"], m2["slug"]])
        self.assertEqual(hist_final[1]["watchedAt"], 2000)

    def test_cinema_anime_scope_isolation(self) -> None:
        cinema_snap = _sample_snapshot(550, "550-movie-fight-club", "Fight Club", "movie", ["Drama"], 139)
        anime_snap = _sample_snapshot(154587, "anime-154587", "Frieren", "tv", ["Fantasy"], 24)

        # Save library, history, watched, and custom lists in both scopes
        self.client.post("/library", headers=self.alice_headers, json={"slug": cinema_snap["slug"], "snapshot": cinema_snap})
        self.client.post("/library", headers=self.alice_headers, json={"slug": anime_snap["slug"], "snapshot": anime_snap})
        self.client.post("/history/marker", headers=self.alice_headers, json={"slug": cinema_snap["slug"], "snapshot": cinema_snap, "season": 0, "episode": 0, "marker": 300})
        self.client.post("/history/marker", headers=self.alice_headers, json={"slug": anime_snap["slug"], "snapshot": anime_snap, "season": 1, "episode": 2, "marker": 420})
        self.client.post("/watched", headers=self.alice_headers, json={"slug": cinema_snap["slug"], "season": 0, "episode": 0, "durationMinutes": 139})
        self.client.post("/watched", headers=self.alice_headers, json={"slug": anime_snap["slug"], "season": 1, "episode": 1, "durationMinutes": 24})
        c_list = self.client.post("/lists", headers=self.alice_headers, json={"name": "Cinema Favs", "scope": "cinema"}).json()
        a_list = self.client.post("/lists", headers=self.alice_headers, json={"name": "Anime Favs", "scope": "anime"}).json()
        self.client.post(f"/lists/{c_list['id']}/items", headers=self.alice_headers, json={"slug": cinema_snap["slug"], "snapshot": cinema_snap})
        self.client.post(f"/lists/{a_list['id']}/items", headers=self.alice_headers, json={"slug": anime_snap["slug"], "snapshot": anime_snap})

        # Verify cinema scope returns ONLY cinema data
        self.assertEqual([x["slug"] for x in self.client.get("/library?scope=cinema", headers=self.alice_headers).json()], [cinema_snap["slug"]])
        self.assertEqual([x["slug"] for x in self.client.get("/history?scope=cinema", headers=self.alice_headers).json()], [cinema_snap["slug"]])
        self.assertEqual([x["name"] for x in self.client.get("/lists?scope=cinema", headers=self.alice_headers).json()], ["Cinema Favs"])
        c_stats = self.client.get("/profile/stats?scope=cinema", headers=self.alice_headers).json()
        self.assertEqual(c_stats["savedCount"], 1)
        self.assertEqual(c_stats["listsCount"], 1)
        self.assertEqual(c_stats["moviesWatched"], 1)
        self.assertEqual(c_stats["episodesWatched"], 0)

        # Verify anime scope returns ONLY anime data
        self.assertEqual([x["slug"] for x in self.client.get("/library?scope=anime", headers=self.alice_headers).json()], [anime_snap["slug"]])
        self.assertEqual([x["slug"] for x in self.client.get("/history?scope=anime", headers=self.alice_headers).json()], [anime_snap["slug"]])
        self.assertEqual([x["name"] for x in self.client.get("/lists?scope=anime", headers=self.alice_headers).json()], ["Anime Favs"])
        a_stats = self.client.get("/profile/stats?scope=anime", headers=self.alice_headers).json()
        self.assertEqual(a_stats["savedCount"], 1)
        self.assertEqual(a_stats["listsCount"], 1)
        self.assertEqual(a_stats["moviesWatched"], 0)
        self.assertEqual(a_stats["episodesWatched"], 1)

        # Clearing anime data MUST NOT affect cinema data
        self.assertEqual(self.client.delete("/library/me?scope=anime", headers=self.alice_headers).status_code, 204)
        self.assertEqual(self.client.delete("/history/me?scope=anime", headers=self.alice_headers).status_code, 204)
        self.assertEqual(self.client.delete("/watched/me?scope=anime", headers=self.alice_headers).status_code, 204)
        self.assertEqual(self.client.delete("/lists/me?scope=anime", headers=self.alice_headers).status_code, 204)

        self.assertEqual(self.client.get("/library?scope=anime", headers=self.alice_headers).json(), [])
        self.assertEqual(self.client.get("/history?scope=anime", headers=self.alice_headers).json(), [])
        self.assertEqual(self.client.get("/lists?scope=anime", headers=self.alice_headers).json(), [])
        # Cinema data stays 100% intact!
        self.assertEqual([x["slug"] for x in self.client.get("/library?scope=cinema", headers=self.alice_headers).json()], [cinema_snap["slug"]])
        self.assertEqual([x["slug"] for x in self.client.get("/history?scope=cinema", headers=self.alice_headers).json()], [cinema_snap["slug"]])
        self.assertEqual([x["name"] for x in self.client.get("/lists?scope=cinema", headers=self.alice_headers).json()], ["Cinema Favs"])


if __name__ == "__main__":
    unittest.main()
