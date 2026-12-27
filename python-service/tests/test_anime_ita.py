"""Unit tests for the Italian Anime provider (AnimeWorld) and /anime/stream."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from typing import Any, Dict, List, Optional
from unittest.mock import patch

from fastapi.testclient import TestClient

import anime
import anime_ita
import auth
import db
import main


class _FakeResponse:
    def __init__(
        self,
        *,
        status_code: int = 200,
        text: str = "",
        json_data: Any = None,
        url: str = "https://example.test/",
    ) -> None:
        self.status_code = status_code
        self._json_data = json_data
        self.text = json.dumps(json_data) if (json_data is not None and not text) else text
        self.url = url

    def json(self) -> Any:
        if self._json_data is not None:
            return self._json_data
        return json.loads(self.text)


def _sample_anipm_series(
    anilist_id: int = 154587,
    mal_id: int = 52991,
    title: str = "Frieren: Beyond Journey's End",
) -> Dict[str, Any]:
    return {
        "anilistId": anilist_id,
        "malId": mal_id,
        "slug": f"anime-{anilist_id}",
        "title": title,
        "nativeTitle": "葬送のフリーレン",
        "format": "TV",
        "status": "Finished",
        "year": 2023,
        "season": "fall",
        "score": 9.1,
        "rating": "PG-13",
        "durationMinutes": 24,
        "episodes": {"total": 28, "sub": 28, "dub": 28},
        "genres": ["Fantasy"],
        "studios": ["MADHOUSE"],
        "adult": False,
        "synopsis": "Journey.",
        "poster": "https://ani.pm/cover.jpg",
        "banner": None,
        "embed": None,
        "views": 1000,
        "episodeList": [],
        "recommendations": [],
    }


class TestAnimeWorldProvider(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory()
        self._orig_db_path = db.DB_PATH
        db.DB_PATH = Path(self._tmpdir.name) / "test.db"
        db.init_db()
        auth.bootstrap_admin()
        anime.clear_anime_cache()
        self.client = TestClient(main.app)

    def tearDown(self) -> None:
        anime.clear_anime_cache()
        db.DB_PATH = self._orig_db_path
        self._tmpdir.cleanup()

    def _admin_headers(self) -> Dict[str, str]:
        with db.connect() as conn:
            row = conn.execute("SELECT id FROM accounts WHERE role = 'admin' LIMIT 1").fetchone()
        assert row is not None
        token = auth.create_session(int(row["id"]))
        return {"Authorization": f"Bearer {token}"}

    def test_admin_can_configure_and_disable_animeworld_domain(self) -> None:
        headers = self._admin_headers()

        res_get = self.client.get("/settings/domains", headers=headers)
        self.assertEqual(res_get.status_code, 200)
        body = res_get.json()
        self.assertEqual(body["animeworldDomain"], anime_ita.DEFAULT_ANIMEWORLD_DOMAIN)
        self.assertNotIn("animeunityDomain", body)

        # Reject private/local hostnames (SSRF guard)
        res_bad = self.client.put(
            "/settings/domains",
            headers=headers,
            json={
                "vixsrcDomain": "vixsrc.to",
                "animeworldDomain": "127.0.0.1",
            },
        )
        self.assertEqual(res_bad.status_code, 422)

        # Customize AnimeWorld domain
        res_custom = self.client.put(
            "/settings/domains",
            headers=headers,
            json={
                "vixsrcDomain": "vixsrc.to",
                "bingeapiDomain": "bingeapi.st",
                "anipmDomain": "ani.pm",
                "animeworldDomain": "animeworld.example",
            },
        )
        self.assertEqual(res_custom.status_code, 200)
        self.assertEqual(res_custom.json()["animeworldDomain"], "animeworld.example")

        cfg_custom = self.client.get("/anime/config").json()
        by_id = {p["id"]: p for p in cfg_custom["providers"]}
        self.assertEqual(list(by_id.keys()), ["anipm", "animeworld"])
        self.assertTrue(by_id["animeworld"]["enabled"])
        self.assertEqual(by_id["animeworld"]["domain"], "animeworld.example")

        # Disable AnimeWorld by setting empty string
        res_off = self.client.put(
            "/settings/domains",
            headers=headers,
            json={
                "vixsrcDomain": "vixsrc.to",
                "bingeapiDomain": "bingeapi.st",
                "anipmDomain": "ani.pm",
                "animeworldDomain": "",
            },
        )
        self.assertEqual(res_off.status_code, 200)
        self.assertEqual(res_off.json()["animeworldDomain"], "")

        cfg_off = self.client.get("/anime/config").json()
        by_id_off = {p["id"]: p for p in cfg_off["providers"]}
        self.assertFalse(by_id_off["animeworld"]["enabled"])

        # Disabled provider returns clean 503 disabled error
        with patch("anime.anime_series", return_value=_sample_anipm_series()):
            res_dis = self.client.get("/anime/stream/154587/1?provider=animeworld&lang=sub")
        self.assertEqual(res_dis.status_code, 503)
        self.assertEqual(res_dis.json()["detail"]["code"], "disabled")

    def test_animeworld_resolves_mp4_with_romaji_fallback_and_avoids_redundant_fetches(self) -> None:
        search_empty_html = '<div class="film-list"></div><div class="clearfix"></div><a href="/play/sidebar-ignore.123" class="name">Sidebar Noise</a>'
        search_romaji_html = """
        <div class="film-list">
          <div class="item">
            <a href="/play/shingeki-no-kyojin.abc1" class="poster">
              <img alt="L&#x27;attacco dei Giganti" />
            </a>
            <a href="/play/shingeki-no-kyojin.abc1" class="name">L&#x27;attacco dei Giganti</a>
          </div>
          <div class="item">
            <a href="/play/shingeki-no-kyojin-2.xyz9" class="poster">
              <img alt="L&#x27;attacco dei Giganti 2" />
            </a>
            <a href="/play/shingeki-no-kyojin-2.xyz9" class="name">L&#x27;attacco dei Giganti 2</a>
          </div>
          <div class="item">
            <a href="/play/shingeki-no-kyojin-ita.def2" class="poster">
              <div class="dub">DUB</div>
              <img alt="L&#x27;attacco dei Giganti (ITA)" />
            </a>
            <a href="/play/shingeki-no-kyojin-ita.def2" class="name">L&#x27;attacco dei Giganti (ITA)</a>
          </div>
        </div>
        <div class="clearfix"></div>
        """
        play_sub_html = """
        <h2 class="title">L&#x27;attacco dei Giganti</h2>
        <dt>Audio:</dt><dd><a href="/filter?language=jp">Giapponese</a></dd>
        <a href="https://anilist.co/anime/16498">AL</a>
        <a href="https://myanimelist.net/anime/16498">MAL</a>
        <div class="server active" data-name="9">
          <a data-id="epTok1" data-episode-num="1" href="/play/shingeki-no-kyojin.abc1/epTok1">1</a>
        </div>
        """
        play_dub_html = """
        <h2 class="title">L&#x27;attacco dei Giganti (ITA)</h2>
        <dt>Audio:</dt><dd><a href="/filter?language=it">Italiano</a></dd>
        <a href="https://anilist.co/anime/16498">AL</a>
        <div class="server active" data-name="9">
          <a data-id="epDub1" data-episode-num="1" href="/play/shingeki-no-kyojin-ita.def2/epDub1">1</a>
        </div>
        """

        requested_urls: List[str] = []

        def fake_get(url: str, params: Optional[Dict[str, Any]] = None, **kwargs: Any) -> _FakeResponse:
            requested_urls.append(url)
            if url.endswith("/search"):
                kw = (params or {}).get("keyword", "")
                if "Shingeki" in kw:
                    return _FakeResponse(url=url, text=search_romaji_html)
                return _FakeResponse(url=url, text=search_empty_html)
            if url.endswith("/play/shingeki-no-kyojin.abc1"):
                return _FakeResponse(url=url, text=play_sub_html)
            if url.endswith("/play/shingeki-no-kyojin-ita.def2"):
                return _FakeResponse(url=url, text=play_dub_html)
            if url.endswith("/api/episode/info"):
                eid = (params or {}).get("id")
                if eid == "epTok1":
                    return _FakeResponse(
                        url=url,
                        json_data={
                            "grabber": "https://cdn.sweetpixel.org/DDL/SnK_01_SUB_ITA.mp4",
                            "target": "/api/episode/serverPlayerAnimeWorld?id=epTok1",
                        },
                    )
                if eid == "epDub1":
                    return _FakeResponse(
                        url=url,
                        json_data={
                            "grabber": "https://cdn.sweetpixel.org/DDL/SnK_01_ITA.mp4",
                            "target": "/api/episode/serverPlayerAnimeWorld?id=epDub1",
                        },
                    )
            raise AssertionError(f"Unexpected URL: {url} params={params}")

        with (
            patch("anime.anime_series", return_value=_sample_anipm_series(16498, 16498, "Attack on Titan")),
            patch("anime_ita._fetch_anilist_alt_titles", return_value=["Shingeki no Kyojin"]),
            patch.object(anime_ita._session, "get", side_effect=fake_get),
        ):
            r_sub = self.client.get("/anime/stream/16498/1?provider=animeworld&lang=sub")
            r_dub = self.client.get("/anime/stream/16498/1?provider=animeworld&lang=dub")

        self.assertEqual(r_sub.status_code, 200)
        self.assertEqual(r_sub.json()["playbackType"], "mp4")
        self.assertEqual(r_sub.json()["url"], "https://cdn.sweetpixel.org/DDL/SnK_01_SUB_ITA.mp4")
        self.assertIsNone(r_sub.json()["embedUrl"])
        self.assertEqual(r_sub.json()["availableLangs"], {"sub": True, "dub": True})

        self.assertEqual(r_dub.status_code, 200)
        self.assertEqual(r_dub.json()["playbackType"], "mp4")
        self.assertEqual(r_dub.json()["url"], "https://cdn.sweetpixel.org/DDL/SnK_01_ITA.mp4")

        # Verify each matched play page was fetched once (episodes reused from memory)
        # and the unrelated season 2 page was never fetched after matching season 1!
        self.assertEqual(sum(1 for u in requested_urls if u.endswith("/play/shingeki-no-kyojin.abc1")), 1)
        self.assertEqual(sum(1 for u in requested_urls if u.endswith("/play/shingeki-no-kyojin-ita.def2")), 1)
        self.assertEqual(sum(1 for u in requested_urls if "shingeki-no-kyojin-2" in u), 0)

    def test_animeworld_returns_lang_unavailable_when_dub_missing(self) -> None:
        search_html = """
        <div class="film-list">
          <div class="item">
            <a href="/play/sub-only.abc1" class="poster"><img alt="Sub Only" /></a>
            <a href="/play/sub-only.abc1" class="name">Sub Only</a>
          </div>
        </div>
        <div class="clearfix"></div>
        """
        play_html = """
        <h2 class="title">Sub Only</h2>
        <dt>Audio:</dt><dd><a href="/filter?language=jp">Giapponese</a></dd>
        <a href="https://anilist.co/anime/77777">AL</a>
        <div class="server active" data-name="9">
          <a data-id="ep1" data-episode-num="1">1</a>
        </div>
        """

        def fake_get(url: str, **kwargs: Any) -> _FakeResponse:
            if url.endswith("/search"):
                return _FakeResponse(url=url, text=search_html)
            if url.endswith("/play/sub-only.abc1"):
                return _FakeResponse(url=url, text=play_html)
            raise AssertionError(f"Unexpected URL: {url}")

        with (
            patch("anime.anime_series", return_value=_sample_anipm_series(77777, 88888, "Sub Only")),
            patch.object(anime_ita._session, "get", side_effect=fake_get),
        ):
            res = self.client.get("/anime/stream/77777/1?provider=animeworld&lang=dub")

        self.assertEqual(res.status_code, 404)
        detail = res.json()["detail"]
        self.assertEqual(detail["code"], "lang_unavailable")
        self.assertEqual(detail["availableLangs"], {"sub": True, "dub": False})

    def test_challenge_response_triggers_cooldown_without_bypass(self) -> None:
        calls = {"count": 0}

        def fake_get(url: str, **kwargs: Any) -> _FakeResponse:
            calls["count"] += 1
            return _FakeResponse(
                status_code=403,
                url=url,
                text="<html><title>Just a moment...</title><div class='cf-browser-verification'></div></html>",
            )

        with (
            patch("anime.anime_series", return_value=_sample_anipm_series()),
            patch.object(anime_ita._session, "get", side_effect=fake_get),
        ):
            r1 = self.client.get("/anime/stream/154587/1?provider=animeworld&lang=sub")
            r2 = self.client.get("/anime/stream/154587/1?provider=animeworld&lang=sub")

        self.assertEqual(r1.status_code, 503)
        self.assertEqual(r1.json()["detail"]["code"], "blocked")
        self.assertEqual(r2.status_code, 503)
        self.assertEqual(r2.json()["detail"]["code"], "blocked")
        self.assertEqual(calls["count"], 1)

    def test_series_lang_it_extracts_italian_synopsis_and_details_from_animeworld(self) -> None:
        search_html = """
        <div class="film-list">
          <div class="item">
            <a href="/play/shingeki-no-kyojin.abc1" class="poster"><img alt="L&#x27;attacco dei Giganti" /></a>
            <a href="/play/shingeki-no-kyojin.abc1" class="name">L&#x27;attacco dei Giganti</a>
          </div>
        </div>
        <div class="clearfix"></div>
        """
        play_html = """
        <h2 class="title">L&#x27;attacco dei Giganti</h2>
        <dt>Audio:</dt><dd><a href="/filter?language=jp">Giapponese</a></dd>
        <dt>Data di Uscita:</dt><dd>7 Aprile 2013</dd>
        <div class="desc">Secoli fa l&#x27;umanità fu quasi sterminata dai giganti.<br/>Eren giura di eliminarli tutti.</div>
        <a href="https://anilist.co/anime/16498">AL</a>
        <div class="server active" data-name="9">
          <a data-id="ep1" data-episode-num="1">1</a>
        </div>
        """

        anipm_payload = {
            "data": {
                **_sample_anipm_series(16498, 16498, "Attack on Titan"),
                "synopsis": "English synopsis from ani.pm.",
                "episodeList": [],
            }
        }

        def fake_get(url: str, **kwargs: Any) -> _FakeResponse:
            if url.endswith("/search"):
                return _FakeResponse(url=url, text=search_html)
            if url.endswith("/play/shingeki-no-kyojin.abc1"):
                return _FakeResponse(url=url, text=play_html)
            raise AssertionError(f"Unexpected URL: {url}")

        with (
            patch("anime._anipm_get", return_value=anipm_payload),
            patch.object(anime_ita._session, "get", side_effect=fake_get),
        ):
            r_it = self.client.get("/anime/series/16498?lang=it")
            r_en = self.client.get("/anime/series/16498?lang=en")

        self.assertEqual(r_it.status_code, 200)
        it_body = r_it.json()
        self.assertIn("umanità fu quasi sterminata", it_body["synopsis"])
        self.assertEqual(it_body["italianTitle"], "L'attacco dei Giganti")
        self.assertEqual(it_body["releaseDate"], "7 Aprile 2013")
        self.assertEqual(it_body["itaAvailable"], {"sub": True, "dub": False})
        self.assertEqual(it_body["metadataSource"], "animeworld")

        # English locale must keep the original ani.pm synopsis untouched
        self.assertEqual(r_en.status_code, 200)
        self.assertEqual(r_en.json()["synopsis"], "English synopsis from ani.pm.")

    def test_series_lang_it_falls_back_to_tmdb_when_animeworld_disabled(self) -> None:
        db.set_setting("animeworld_domain", "")
        anipm_payload = {
            "data": {
                **_sample_anipm_series(154587, 52991, "Frieren: Beyond Journey's End"),
                "synopsis": "English synopsis.",
                "episodeList": [],
            }
        }
        tmdb_search = {
            "results": [
                {
                    "id": 209867,
                    "name": "Frieren - Oltre la fine del viaggio",
                    "original_name": "葬送のフリーレン",
                    "overview": "Dopo la sconfitta del Re Demone, l'elfa Frieren intraprende un nuovo viaggio.",
                    "first_air_date": "2023-09-29",
                    "genre_ids": [16, 10759, 18],
                }
            ]
        }

        def fake_get(url: str, **kwargs: Any) -> _FakeResponse:
            if "api.themoviedb.org/3/search/tv" in url:
                return _FakeResponse(url=url, json_data=tmdb_search)
            raise AssertionError(f"Unexpected URL: {url}")

        with (
            patch("anime._anipm_get", return_value=anipm_payload),
            patch.object(anime_ita._session, "get", side_effect=fake_get),
        ):
            r_it = self.client.get("/anime/series/154587?lang=it")

        self.assertEqual(r_it.status_code, 200)
        body = r_it.json()
        self.assertIn("sconfitta del Re Demone", body["synopsis"])
        self.assertEqual(body["italianTitle"], "Frieren - Oltre la fine del viaggio")
        self.assertEqual(body["metadataSource"], "tmdb")


if __name__ == "__main__":
    unittest.main()
