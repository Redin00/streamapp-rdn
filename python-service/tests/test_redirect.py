import threading
import unittest
from unittest.mock import MagicMock, patch
import requests

import anime
import anime_ita
import main
from db import get_setting, set_setting


class TestDomainRedirect(unittest.TestCase):
    def setUp(self):
        self.orig_vixsrc_domain = main.VIXSRC_DOMAIN
        self.orig_binge_domain = main.BINGEAPI_DOMAIN
        self.orig_anipm_domain = get_setting("anipm_domain", anime.DEFAULT_ANIPM_DOMAIN)
        self.orig_aw_domain = get_setting("animeworld_domain", anime_ita.DEFAULT_ANIMEWORLD_DOMAIN)

        set_setting("vixsrc_domain", "vixsrc-test.old")
        set_setting("bingeapi_domain", "bingeapi-test.old")
        set_setting("anipm_domain", "anipm-test.old")
        set_setting("animeworld_domain", "www.animeworld-test.old")

        anime.clear_anime_cache()
        main.configure_domains("vixsrc-test.old", bingeapi_domain="bingeapi-test.old")
        main._last_connect_domain_check = 0.0
        main._connect_domain_check_running = False

    def tearDown(self):
        set_setting("vixsrc_domain", self.orig_vixsrc_domain)
        set_setting("bingeapi_domain", self.orig_binge_domain)
        set_setting("anipm_domain", self.orig_anipm_domain)
        set_setting("animeworld_domain", self.orig_aw_domain)
        anime.clear_anime_cache()
        main.configure_domains(self.orig_vixsrc_domain, bingeapi_domain=self.orig_binge_domain)
        main._last_connect_domain_check = 0.0
        main._connect_domain_check_running = False

    @patch("main.requests.get")
    def test_vixsrc_redirect_to_new_domain(self, mock_get):
        mock_resp = MagicMock()
        mock_resp.url = "https://vixcloud.co/"
        mock_resp.text = "<html>vixsrc player</html>"
        mock_resp.status_code = 200
        mock_get.return_value = mock_resp

        result = main.check_vixsrc_redirect()

        self.assertTrue(result["checked"])
        self.assertTrue(result["redirected"])
        self.assertEqual(result["currentDomain"], "vixcloud.co")
        self.assertEqual(main.VIXSRC_DOMAIN, "vixcloud.co")
        self.assertEqual(get_setting("vixsrc_domain"), "vixcloud.co")

    @patch("main.requests.get")
    def test_vixsrc_no_redirect(self, mock_get):
        mock_resp = MagicMock()
        mock_resp.url = "https://vixsrc-test.old/"
        mock_resp.text = "<html>vixsrc player</html>"
        mock_resp.status_code = 200
        mock_get.return_value = mock_resp

        result = main.check_vixsrc_redirect()

        self.assertTrue(result["checked"])
        self.assertFalse(result["redirected"])
        self.assertEqual(result["currentDomain"], "vixsrc-test.old")
        self.assertEqual(main.VIXSRC_DOMAIN, "vixsrc-test.old")

    @patch("main.requests.get")
    def test_vixsrc_blocks_sinkhole(self, mock_get):
        mock_resp = MagicMock()
        mock_resp.url = "http://block.gov.it/notice"
        mock_resp.text = "<html>Blocked</html>"
        mock_resp.status_code = 200
        mock_get.return_value = mock_resp

        result = main.check_vixsrc_redirect()

        self.assertTrue(result["checked"])
        self.assertFalse(result["redirected"])
        self.assertEqual(main.VIXSRC_DOMAIN, "vixsrc-test.old")

    @patch("main.requests.get")
    def test_bingeapi_embed_redirect_and_landing_discovery(self, mock_get):
        hop1 = MagicMock()
        hop1.status_code = 302
        hop1.headers = {"location": "https://bingeapi.new/embed/movie/550"}
        hop1.url = "https://bingeapi-test.old/embed/movie/550"

        hop2 = MagicMock()
        hop2.status_code = 200
        hop2.headers = {}
        hop2.url = "https://bingeapi.new/embed/movie/550"
        hop2.text = "<html><script>bingeapi_player_command</script></html>"

        mock_get.side_effect = [hop1, hop2]
        result = main.check_bingeapi_redirect(force=True)

        self.assertTrue(result["checked"])
        self.assertTrue(result["redirected"])
        self.assertEqual(result["currentDomain"], "bingeapi.new")
        self.assertEqual(get_setting("bingeapi_domain"), "bingeapi.new")

        # When embed domain goes offline, discover active embed host via bingeapi.com landing page
        set_setting("bingeapi_domain", "bingeapi-dead.old")
        main.configure_domains("vixsrc-test.old", bingeapi_domain="bingeapi-dead.old")

        def fake_discover(url, **kwargs):
            if "bingeapi-dead.old" in url:
                raise requests.ConnectionError("DNS failed")
            if url == "https://bingeapi.com/":
                r = MagicMock()
                r.status_code = 200
                r.text = '<iframe src="https://bingeapi.live/embed/movie/550"></iframe>'
                return r
            if url == "https://bingeapi.live/embed/movie/550":
                r = MagicMock()
                r.status_code = 200
                r.url = url
                r.text = "<html><script>bingeapi_player_command</script></html>"
                return r
            raise AssertionError(f"Unexpected URL: {url}")

        mock_get.side_effect = fake_discover
        res_disc = main.check_bingeapi_redirect(force=True)
        self.assertTrue(res_disc["redirected"])
        self.assertEqual(res_disc["currentDomain"], "bingeapi.live")
        self.assertEqual(get_setting("bingeapi_domain"), "bingeapi.live")

    def test_anipm_redirect_requires_valid_partner_api_json(self):
        hop1 = MagicMock()
        hop1.status_code = 301
        hop1.headers = {"location": "https://anipm.new/api/partner/v1/top?limit=1"}
        hop1.url = "https://anipm-test.old/api/partner/v1/top?limit=1"

        hop2 = MagicMock()
        hop2.status_code = 200
        hop2.headers = {}
        hop2.url = "https://anipm.new/api/partner/v1/top?limit=1"
        hop2.json.return_value = {"data": [{"anilistId": 154587}]}

        result = anime.check_anipm_redirect(force=True, http_get=MagicMock(side_effect=[hop1, hop2]))
        self.assertTrue(result["checked"])
        self.assertTrue(result["redirected"])
        self.assertEqual(result["currentDomain"], "anipm.new")
        self.assertEqual(get_setting("anipm_domain"), "anipm.new")

    def test_animeworld_redirect_to_new_domain_persists_setting(self):
        hop1 = MagicMock()
        hop1.status_code = 301
        hop1.headers = {"location": "https://www.animeworld.ac/"}
        hop1.url = "https://www.animeworld-test.old/"

        hop2 = MagicMock()
        hop2.status_code = 200
        hop2.headers = {}
        hop2.url = "https://www.animeworld.ac/"
        hop2.text = "<html><title>AnimeWorld</title></html>"

        mock_get = MagicMock(side_effect=[hop1, hop2])
        result = anime_ita.check_animeworld_redirect(force=True, http_get=mock_get)

        self.assertTrue(result["checked"])
        self.assertTrue(result["redirected"])
        self.assertEqual(result["previousDomain"], "www.animeworld-test.old")
        self.assertEqual(result["currentDomain"], "www.animeworld.ac")
        self.assertEqual(get_setting("animeworld_domain"), "www.animeworld.ac")

    def test_animeworld_blocks_sinkhole_redirect(self):
        hop1 = MagicMock()
        hop1.status_code = 302
        hop1.headers = {"location": "https://block.agcom.it/notice"}
        hop1.url = "https://www.animeworld-test.old/"

        result = anime_ita.check_animeworld_redirect(force=True, http_get=MagicMock(return_value=hop1))

        self.assertTrue(result["checked"])
        self.assertFalse(result["redirected"])
        self.assertEqual(get_setting("animeworld_domain"), "www.animeworld-test.old")

    def test_animeworld_inline_redirect_updates_domain(self):
        fake_resp = MagicMock()
        fake_resp.status_code = 200
        fake_resp.url = "https://www.animeworld.ac/search?keyword=Frieren"
        fake_resp.text = "<html><title>AnimeWorld - Frieren</title></html>"

        with patch.object(anime_ita._session, "get", return_value=fake_resp):
            anime_ita._http_get(
                "animeworld",
                "https://www.animeworld-test.old/search",
                params={"keyword": "Frieren"},
            )

        self.assertEqual(get_setting("animeworld_domain"), "www.animeworld.ac")

    @patch("main.requests.get")
    def test_check_all_domains_redirect_updates_all_four_providers(self, mock_get):
        def fake_get(url, **kwargs):
            resp = MagicMock()
            resp.status_code = 200
            resp.headers = {}
            if "animeworld" in url:
                resp.url = "https://www.animeworld.ac/"
                resp.text = "<html><title>AnimeWorld</title></html>"
            elif "bingeapi" in url:
                resp.url = "https://bingeapi.next/embed/movie/550"
                resp.text = "<html><script>bingeapi_player_command</script></html>"
            elif "anipm" in url:
                resp.url = "https://ani.next/api/partner/v1/top?limit=1"
                resp.json.return_value = {"data": []}
            else:
                resp.url = "https://vixcloud.to/"
                resp.text = "<html>vixsrc player</html>"
            return resp

        mock_get.side_effect = fake_get
        result = main.check_all_domains_redirect(force=True)

        self.assertTrue(result["checked"])
        self.assertTrue(result["redirected"])
        self.assertEqual(result["vixsrc"]["currentDomain"], "vixcloud.to")
        self.assertEqual(result["bingeapi"]["currentDomain"], "bingeapi.next")
        self.assertEqual(result["anipm"]["currentDomain"], "ani.next")
        self.assertEqual(result["animeworld"]["currentDomain"], "www.animeworld.ac")
        self.assertEqual(
            [d["id"] for d in result["updatedDomains"]],
            ["vixsrc", "bingeapi", "anipm", "animeworld"],
        )

    def test_on_connect_background_check_runs_once_and_throttles(self):
        done = threading.Event()
        calls = {"count": 0}

        def fake_check(force=False):
            calls["count"] += 1
            done.set()
            return {"checked": True, "redirected": False, "updatedDomains": []}

        with patch("main.check_all_domains_redirect", side_effect=fake_check):
            started_first = main.trigger_background_domain_check_if_stale(force_enable=True)
            self.assertTrue(done.wait(timeout=3.0))
            started_second = main.trigger_background_domain_check_if_stale(force_enable=True)

        self.assertTrue(started_first)
        self.assertFalse(started_second)
        self.assertEqual(calls["count"], 1)


if __name__ == "__main__":
    unittest.main()
