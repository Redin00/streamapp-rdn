"""Unit tests for the dedicated Anime API router backed by ani.pm Partner API."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

import anime
import db
import main


def _sample_title(anilist_id: int, title: str, *, genre: str = "Fantasy", adult: bool = False) -> dict:
    return {
        "anilistId": anilist_id,
        "malId": anilist_id + 1000,
        "title": title,
        "nativeTitle": "テスト",
        "format": "TV",
        "status": "Finished",
        "year": 2024,
        "season": "fall",
        "score": 8.95,
        "rating": "PG-13",
        "durationMinutes": 24,
        "episodes": {"total": 24, "sub": 24, "dub": 12},
        "genres": [genre, "Adventure"],
        "studios": ["MADHOUSE"],
        "adult": adult,
        "synopsis": "An epic anime journey.",
        "poster": f"https://ani.pm/api/anime/cover?anilistId={anilist_id}",
        "banner": None,
        "embed": f"https://ani.pm/embed/ani/{anilist_id}/1/sub",
        "views": 123456,
    }


class TestAnimeApi(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory()
        self._orig_db_path = db.DB_PATH
        db.DB_PATH = Path(self._tmpdir.name) / "test.db"
        db.init_db()
        anime.clear_anime_cache()
        self.client = TestClient(main.app)

    def tearDown(self) -> None:
        anime.clear_anime_cache()
        db.DB_PATH = self._orig_db_path
        self._tmpdir.cleanup()

    def test_anime_config_default(self) -> None:
        res = self.client.get("/anime/config")
        self.assertEqual(res.status_code, 200)
        body = res.json()
        self.assertEqual(body["domain"], "ani.pm")
        self.assertTrue(body["enabled"])
        provider_ids = [p["id"] for p in body.get("providers", [])]
        self.assertEqual(provider_ids, ["anipm", "animeworld"])

    def test_anime_top_filters_adult_and_normalizes(self) -> None:
        fake_payload = {
            "data": [
                _sample_title(154587, "Frieren"),
                _sample_title(999999, "Hidden Adult Title", adult=True),
            ],
            "range": "week",
            "total": 2,
        }
        with patch("anime._anipm_get", return_value=fake_payload) as mock_get:
            res = self.client.get("/anime/top?range=week&genre=Fantasy&format=TV&limit=10")
        self.assertEqual(res.status_code, 200)
        body = res.json()
        self.assertEqual(len(body["items"]), 1)
        self.assertEqual(body["items"][0]["slug"], "anime-154587")
        self.assertEqual(body["items"][0]["episodes"]["dub"], 12)
        mock_get.assert_called_once_with(
            "/top", {"range": "week", "limit": 10, "genre": "Fantasy", "format": "TV"}
        )

    def test_anime_recent_and_schedule_and_search(self) -> None:
        recent_payload = {
            "data": [
                {
                    "anilistId": 21,
                    "title": "One Piece",
                    "poster": "https://ani.pm/api/anime/cover?anilistId=21",
                    "episode": 1180,
                    "episodeTitle": "New Dawn",
                    "sub": True,
                    "dub": False,
                    "addedAt": "2026-12-27T01:00:00.000Z",
                    "runtimeSeconds": 1440,
                    "adult": False,
                    "embed": "https://ani.pm/embed/ani/21/1180/sub",
                }
            ],
            "page": 1,
            "total": 100,
            "hasMore": True,
        }
        with patch("anime._anipm_get", return_value=recent_payload):
            r_rec = self.client.get("/anime/recent?page=1&limit=10")
        self.assertEqual(r_rec.status_code, 200)
        self.assertEqual(r_rec.json()["items"][0]["episode"], 1180)
        self.assertTrue(r_rec.json()["hasMore"])

        sched_payload = {
            "data": [
                {
                    "anilistId": 178083,
                    "title": "Tokyo Revengers",
                    "nativeTitle": "東京リベンジャーズ",
                    "poster": "https://ani.pm/api/anime/cover?anilistId=178083",
                    "episode": 13,
                    "kind": "sub",
                    "airingAt": "2026-12-27T17:00:00.000Z",
                    "final": True,
                    "delayed": False,
                    "onAniPm": True,
                    "adult": False,
                    "embed": "https://ani.pm/embed/ani/178083/13/sub",
                }
            ]
        }
        with patch("anime._anipm_get", return_value=sched_payload):
            r_sched = self.client.get("/anime/schedule")
        self.assertEqual(r_sched.status_code, 200)
        self.assertEqual(r_sched.json()[0]["slug"], "anime-178083")
        self.assertTrue(r_sched.json()[0]["final"])

        search_payload = {
            "data": [
                _sample_title(154587, "Frieren"),
                _sample_title(113417, "Overflow (TV ver.)", adult=True),
            ],
            "page": 1,
            "total": 2,
            "hasMore": False,
        }
        with patch("anime._anipm_get", return_value=search_payload):
            r_search = self.client.get("/anime/search?q=frieren")
        self.assertEqual(r_search.status_code, 200)
        self.assertEqual([i["anilistId"] for i in r_search.json()["items"]], [154587, 113417])

        self.assertEqual(self.client.get("/anime/search?q=a").status_code, 422)

    def test_anime_series_includes_sorted_episodes_and_recommendations(self) -> None:
        series_payload = {
            "data": {
                **_sample_title(154587, "Frieren"),
                "episodeList": [
                    {
                        "number": 2,
                        "title": "Ep 2",
                        "runtimeSeconds": 1440,
                        "aired": None,
                        "thumbnail": None,
                        "available": {"sub": True, "dub": True, "subHard": True, "dubHard": False},
                        "embed": {
                            "sub": "https://ani.pm/embed/ani/154587/2/sub",
                            "dub": "https://ani.pm/embed/ani/154587/2/dub",
                        },
                    },
                    {
                        "number": 1,
                        "title": "Ep 1",
                        "runtimeSeconds": 1560,
                        "aired": None,
                        "thumbnail": None,
                        "available": {"sub": True, "dub": True, "subHard": True, "dubHard": False},
                        "embed": {
                            "sub": "https://ani.pm/embed/ani/154587/1/sub",
                            "dub": "https://ani.pm/embed/ani/154587/1/dub",
                        },
                    },
                ],
            }
        }
        rec_payload = {
            "data": [
                _sample_title(154587, "Frieren"),  # self must be excluded
                _sample_title(16498, "Attack on Titan", genre="Fantasy"),
            ]
        }

        def fake_get(path: str, params: dict | None = None) -> dict:
            if path == "/series/154587":
                return series_payload
            if path == "/top":
                return rec_payload
            raise AssertionError(f"Unexpected path: {path}")

        with patch("anime._anipm_get", side_effect=fake_get):
            res = self.client.get("/anime/series/154587")

        self.assertEqual(res.status_code, 200)
        body = res.json()
        self.assertEqual([ep["number"] for ep in body["episodeList"]], [1, 2])
        self.assertEqual([rec["anilistId"] for rec in body["recommendations"]], [16498])


if __name__ == "__main__":
    unittest.main()
