"""Unit tests for Italian Anime providers (AnimeUnity & AnimeWorld) and /anime/stream."""

from __future__ import annotations

import html
import json
import tempfile
import unittest
from pathlib import Path
from typing import Any, Dict, Optional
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


def _inertia_html(props: Dict[str, Any]) -> str:
    payload = html.escape(json.dumps({"component": "Anime", "props": props}), quote=True)
    return f'<html><body><div id="app" data-page="{payload}"></div></body></html>'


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


class TestAnimeItaProviders(unittest.TestCase):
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

    def test_admin_can_configure_and_disable_ita_domains(self) -> None:
        headers = self._admin_headers()

        res_get = self.client.get("/settings/domains", headers=headers)
        self.assertEqual(res_get.status_code, 200)
        body = res_get.json()
        self.assertEqual(body["animeunityDomain"], anime_ita.DEFAULT_ANIMEUNITY_DOMAIN)
        self.assertEqual(body["animeworldDomain"], anime_ita.DEFAULT_ANIMEWORLD_DOMAIN)

        # Reject private/local hostnames (SSRF guard)
        res_bad = self.client.put(
            "/settings/domains",
            headers=headers,
            json={
                "vixsrcDomain": "vixsrc.to",
                "animeunityDomain": "127.0.0.1",
            },
        )
        self.assertEqual(res_bad.status_code, 422)

        # Disable AnimeWorld by setting empty string, customize AnimeUnity domain
        res_put = self.client.put(
            "/settings/domains",
            headers=headers,
            json={
                "vixsrcDomain": "vixsrc.to",
                "bingeapiDomain": "bingeapi.st",
                "anipmDomain": "ani.pm",
                "animeunityDomain": "animeunity.example",
                "animeworldDomain": "",
            },
        )
        self.assertEqual(res_put.status_code, 200)
        self.assertEqual(res_put.json()["animeunityDomain"], "animeunity.example")
        self.assertEqual(res_put.json()["animeworldDomain"], "")

        cfg = self.client.get("/anime/config").json()
        by_id = {p["id"]: p for p in cfg["providers"]}
        self.assertTrue(by_id["animeunity"]["enabled"])
        self.assertEqual(by_id["animeunity"]["domain"], "animeunity.example")
        self.assertFalse(by_id["animeworld"]["enabled"])

        # Disabled provider returns clean 503 disabled error
        with patch("anime.anime_series", return_value=_sample_anipm_series()):
            res_dis = self.client.get("/anime/stream/154587/1?provider=animeworld&lang=sub")
        self.assertEqual(res_dis.status_code, 503)
        self.assertEqual(res_dis.json()["detail"]["code"], "disabled")

    def test_animeunity_resolves_hls_sub_and_dub_and_handles_asn_fallback(self) -> None:
        vixcloud_hls_page = """
        <script>
        window.masterPlaylist = {
            params: {
                'token': 'abc123tok',
                'expires': '1999999999',
                'asn': '',
            },
            url: 'https://vixcloud.cc/playlist/224978',
        }
        window.canPlayFHD = true
        </script>
        """
        vixcloud_asn_page = """
        <script>
        window.masterPlaylist = {
            params: {
                'token': 'abc123tok',
                'expires': '1999999999',
                'asn': '12345',
            },
            url: 'https://vixcloud.cc/playlist/321087',
        }
        window.canPlayFHD = true
        </script>
        """

        def fake_get(url: str, params: Optional[Dict[str, Any]] = None, **kwargs: Any) -> _FakeResponse:
            if url.endswith("/api/search"):
                return _FakeResponse(
                    url=url,
                    json_data={
                        "data": [
                            {
                                "id": 4851,
                                "slug": "frieren-beyond-journeys-end",
                                "title": "Frieren: Beyond Journey's End",
                                "title_ja": "Sousou no Frieren",
                                "type": "tv",
                                "year": 2023,
                            }
                        ]
                    },
                )
            if url.endswith("/anime/4851-frieren-beyond-journeys-end"):
                return _FakeResponse(
                    url=url,
                    text=_inertia_html(
                        {
                            "anime": {
                                "id": 4851,
                                "slug": "frieren-beyond-journeys-end",
                                "title": "Frieren: Beyond Journey's End",
                                "anilist_id": 154587,
                                "mal_id": 52991,
                                "variants": [
                                    {"language": "jpn", "episodes_count": 28},
                                    {"language": "ita", "episodes_count": 28},
                                ],
                            }
                        }
                    ),
                )
            if url.endswith("/api/anime/4851/episodes"):
                return _FakeResponse(
                    url=url,
                    json_data={
                        "episodes": [
                            {
                                "id": 61695,
                                "number": "1",
                                "seq_number_start": 1,
                                "seq_number_end": 1,
                                "videos": [
                                    {"id": 74008, "language": "jpn", "scws_id": 224978, "is_hidden": False},
                                    {"id": 74644, "language": "ita", "scws_id": 321087, "is_hidden": False},
                                ],
                            }
                        ]
                    },
                )
            if url.endswith("/anime/4851-frieren-beyond-journeys-end/74008"):
                return _FakeResponse(
                    url=url,
                    text=_inertia_html(
                        {"embedUrl": "https://vixcloud.cc/embed/224978?token=t1&expires=1999999999"}
                    ),
                )
            if url.endswith("/anime/4851-frieren-beyond-journeys-end/74644"):
                return _FakeResponse(
                    url=url,
                    text=_inertia_html(
                        {"embedUrl": "https://vixcloud.cc/embed/321087?token=t2&expires=1999999999"}
                    ),
                )
            if "vixcloud.cc/embed/224978" in url:
                return _FakeResponse(url=url, text=vixcloud_hls_page)
            if "vixcloud.cc/embed/321087" in url:
                return _FakeResponse(url=url, text=vixcloud_asn_page)
            raise AssertionError(f"Unexpected URL: {url}")

        with (
            patch("anime.anime_series", return_value=_sample_anipm_series()),
            patch.object(anime_ita._session, "get", side_effect=fake_get),
        ):
            r_sub = self.client.get("/anime/stream/154587/1?provider=animeunity&lang=sub")
            r_dub = self.client.get("/anime/stream/154587/1?provider=animeunity&lang=dub")

        self.assertEqual(r_sub.status_code, 200)
        sub_body = r_sub.json()
        self.assertEqual(sub_body["playbackType"], "hls")
        self.assertIn("https://vixcloud.cc/playlist/224978?token=abc123tok&expires=1999999999&h=1", sub_body["url"])
        self.assertTrue(sub_body["fhd"])
        self.assertEqual(sub_body["availableLangs"], {"sub": True, "dub": True})

        # ASN-locked DUB gracefully falls back to embed iframe
        self.assertEqual(r_dub.status_code, 200)
        dub_body = r_dub.json()
        self.assertEqual(dub_body["playbackType"], "embed")
        self.assertIn("vixcloud.cc/embed/321087", dub_body["url"])

    def test_animeunity_returns_lang_unavailable_when_dub_missing(self) -> None:
        def fake_get(url: str, params: Optional[Dict[str, Any]] = None, **kwargs: Any) -> _FakeResponse:
            if url.endswith("/api/search"):
                return _FakeResponse(
                    url=url,
                    json_data={"data": [{"id": 100, "slug": "sub-only", "title": "Sub Only", "year": 2024}]},
                )
            if url.endswith("/anime/100-sub-only"):
                return _FakeResponse(
                    url=url,
                    text=_inertia_html(
                        {
                            "anime": {
                                "id": 100,
                                "slug": "sub-only",
                                "title": "Sub Only",
                                "anilist_id": 77777,
                                "variants": [{"language": "jpn", "episodes_count": 12}],
                            }
                        }
                    ),
                )
            raise AssertionError(f"Unexpected URL: {url}")

        with (
            patch("anime.anime_series", return_value=_sample_anipm_series(77777, 88888, "Sub Only")),
            patch.object(anime_ita._session, "get", side_effect=fake_get),
        ):
            res = self.client.get("/anime/stream/77777/1?provider=animeunity&lang=dub")

        self.assertEqual(res.status_code, 404)
        detail = res.json()["detail"]
        self.assertEqual(detail["code"], "lang_unavailable")
        self.assertEqual(detail["availableLangs"], {"sub": True, "dub": False})

    def test_animeworld_resolves_mp4_with_romaji_fallback_and_ignores_sidebar(self) -> None:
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

        def fake_get(url: str, params: Optional[Dict[str, Any]] = None, **kwargs: Any) -> _FakeResponse:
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
        self.assertEqual(r_sub.json()["availableLangs"], {"sub": True, "dub": True})

        self.assertEqual(r_dub.status_code, 200)
        self.assertEqual(r_dub.json()["playbackType"], "mp4")
        self.assertEqual(r_dub.json()["url"], "https://cdn.sweetpixel.org/DDL/SnK_01_ITA.mp4")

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
            r1 = self.client.get("/anime/stream/154587/1?provider=animeunity&lang=sub")
            r2 = self.client.get("/anime/stream/154587/1?provider=animeunity&lang=sub")

        self.assertEqual(r1.status_code, 503)
        self.assertEqual(r1.json()["detail"]["code"], "blocked")
        self.assertEqual(r2.status_code, 503)
        self.assertEqual(r2.json()["detail"]["code"], "blocked")
        # Second request must hit the circuit-breaker without calling upstream again
        self.assertEqual(calls["count"], 1)


if __name__ == "__main__":
    unittest.main()
