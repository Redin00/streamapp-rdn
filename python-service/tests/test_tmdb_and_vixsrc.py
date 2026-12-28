import unittest
from unittest.mock import MagicMock, patch
from fastapi import HTTPException

import main


class TestTmdbAndVixsrc(unittest.TestCase):
    def setUp(self):
        main._cache.clear()
        main.clear_db_cache()

    def test_summary_from_tmdb_movie(self):
        item = {
            "id": 533535,
            "title": "Deadpool & Wolverine",
            "media_type": "movie",
            "release_date": "2024-07-24",
            "vote_average": 7.7,
            "poster_path": "/8cdWjvZQUExUUTzyp4t6EDMubfO.jpg",
            "backdrop_path": "/yDHYTfA3R0jFYba16jBB1ef8oIt.jpg",
            "genre_ids": [28, 35, 878],
        }
        summary = main.summary_from_tmdb(item)
        self.assertEqual(summary["id"], 533535)
        self.assertEqual(summary["name"], "Deadpool & Wolverine")
        self.assertEqual(summary["type"], "movie")
        self.assertEqual(summary["year"], 2024)
        self.assertEqual(summary["score"], 7.7)
        self.assertTrue(summary["posterUrl"].endswith("/8cdWjvZQUExUUTzyp4t6EDMubfO.jpg"))
        self.assertTrue(summary["backdropUrl"].endswith("/yDHYTfA3R0jFYba16jBB1ef8oIt.jpg"))
        self.assertIn("Azione", summary["genres"])
        self.assertIn("Commedia", summary["genres"])
        self.assertIn("Fantascienza", summary["genres"])
        self.assertIn("533535", summary["slug"])

    def test_summary_from_tmdb_tv(self):
        item = {
            "id": 94605,
            "name": "Arcane",
            "media_type": "tv",
            "first_air_date": "2021-11-06",
            "vote_average": 8.8,
            "poster_path": "/fqldf2t8ztc9aiwn39Rbm3Ft4j7.jpg",
            "backdrop_path": None,
            "genre_ids": [16, 10765, 10759],
            "number_of_seasons": 2,
        }
        summary = main.summary_from_tmdb(item)
        self.assertEqual(summary["id"], 94605)
        self.assertEqual(summary["name"], "Arcane")
        self.assertEqual(summary["type"], "tv")
        self.assertEqual(summary["year"], 2021)
        self.assertEqual(summary["score"], 8.8)
        self.assertEqual(summary["seasonsCount"], 2)

    def test_detail_from_tmdb_movie(self):
        data = {
            "id": 550,
            "title": "Fight Club",
            "release_date": "1999-10-15",
            "vote_average": 8.4,
            "overview": "A ticking-time-bomb insomniac...",
            "runtime": 139,
            "status": "Released",
            "genres": [{"id": 18, "name": "Dramma"}],
            "credits": {"cast": [{"name": "Edward Norton"}, {"name": "Brad Pitt"}]},
            "videos": {
                "results": [
                    {"site": "YouTube", "type": "Trailer", "key": "O1DTD_A2428"}
                ]
            },
            "imdb_id": "tt0137523",
        }
        detail = main.detail_from_tmdb(data, "movie")
        self.assertEqual(detail["id"], 550)
        self.assertEqual(detail["tmdbId"], 550)
        self.assertEqual(detail["imdbId"], "tt0137523")
        self.assertEqual(detail["name"], "Fight Club")
        self.assertEqual(detail["quality"], "HD")
        self.assertEqual(detail["runtime"], 139)
        self.assertEqual(detail["status"], "Released")
        self.assertEqual(detail["cast"], ["Edward Norton", "Brad Pitt"])
        self.assertEqual(detail["trailerUrl"], "https://www.youtube.com/watch?v=O1DTD_A2428")
        self.assertEqual(detail["seasons"], [])

    @patch("main.tmdb_get")
    def test_detail_from_tmdb_tv_with_seasons(self, mock_tmdb_get):
        mock_tmdb_get.return_value = {
            "season_number": 1,
            "episodes": [
                {"id": 101, "episode_number": 1, "name": "Episodio 1", "overview": "Plot 1", "runtime": 42},
                {"id": 102, "episode_number": 2, "name": "Episodio 2", "overview": "Plot 2", "runtime": 45},
            ]
        }
        data = {
            "id": 1396,
            "name": "Breaking Bad",
            "first_air_date": "2008-01-20",
            "vote_average": 8.9,
            "overview": "A chemistry teacher diagnosed with cancer...",
            "status": "Ended",
            "genres": [{"id": 18, "name": "Dramma"}],
            "seasons": [
                {"season_number": 0, "name": "Speciali"},
                {"season_number": 1, "name": "Stagione 1"},
            ],
            "credits": {"cast": [{"name": "Bryan Cranston"}]},
            "videos": {"results": []},
        }
        detail = main.detail_from_tmdb(data, "tv")
        self.assertEqual(detail["id"], 1396)
        self.assertEqual(detail["type"], "tv")
        self.assertEqual(len(detail["seasons"]), 1)
        self.assertEqual(detail["seasons"][0]["number"], 1)
        self.assertEqual(len(detail["seasons"][0]["episodes"]), 2)
        self.assertEqual(detail["seasons"][0]["episodes"][0]["number"], 1)

    def test_tmdb_get_raises_503_when_no_api_key(self):
        orig_key = main.TMDB_API_KEY
        try:
            main.TMDB_API_KEY = ""
            with patch.dict("os.environ", {"TMDB_API_KEY": ""}):
                with self.assertRaises(HTTPException) as ctx:
                    main.tmdb_get("/movie/550")
                self.assertEqual(ctx.exception.status_code, 503)
                self.assertIn("TMDB_API_KEY is not configured", ctx.exception.detail)
        finally:
            main.TMDB_API_KEY = orig_key

    @patch("main.requests.get")
    def test_tmdb_get_uses_bearer_token_for_v4(self, mock_get):
        orig_key = main.TMDB_API_KEY
        try:
            main.TMDB_API_KEY = "eyJhbGciOiJIUzI1NiJ9.eyJhdWQiOiIxMjM0NTYifQ.signature"
            mock_resp = MagicMock()
            mock_resp.status_code = 200
            mock_resp.json.return_value = {"id": 550, "title": "Fight Club"}
            mock_get.return_value = mock_resp

            data = main.tmdb_get("/movie/550")
            self.assertEqual(data["id"], 550)
            mock_get.assert_called_once()
            _, kwargs = mock_get.call_args
            self.assertEqual(kwargs["headers"]["Authorization"], f"Bearer {main.TMDB_API_KEY}")
        finally:
            main.TMDB_API_KEY = orig_key

    @patch("main.requests.get")
    def test_tmdb_get_uses_api_key_query_param_for_v3(self, mock_get):
        orig_key = main.TMDB_API_KEY
        try:
            main.TMDB_API_KEY = "0123456789abcdef0123456789abcdef"
            mock_resp = MagicMock()
            mock_resp.status_code = 200
            mock_resp.json.return_value = {"id": 550, "title": "Fight Club"}
            mock_get.return_value = mock_resp

            data = main.tmdb_get("/movie/550")
            self.assertEqual(data["id"], 550)
            mock_get.assert_called_once()
            _, kwargs = mock_get.call_args
            self.assertEqual(kwargs["params"]["api_key"], "0123456789abcdef0123456789abcdef")
        finally:
            main.TMDB_API_KEY = orig_key

    def test_health_endpoint(self):
        res = main.health()
        self.assertTrue(res["ok"])
        self.assertIn("vixsrc_domain", res)
        self.assertIn("tmdb_configured", res)

    def test_stats_endpoint(self):
        res = main.stats()
        self.assertIn("totalTitles", res)
        self.assertIn("movies", res)
        self.assertIn("series", res)
        self.assertIn("averageScore", res)
        self.assertIn("genreBreakdown", res)
        self.assertIn("weeklyViews", res)

    @patch("main.tmdb_get")
    def test_catalogue_movie_pagination_and_genre(self, mock_tmdb_get):
        mock_tmdb_get.return_value = {
            "page": 2,
            "total_pages": 600,
            "total_results": 12000,
            "results": [
                {
                    "id": 550,
                    "title": "Fight Club",
                    "release_date": "1999-10-15",
                    "vote_average": 8.4,
                    "genre_ids": [18],
                }
            ],
        }
        res = main.catalogue(page=2, type="movie", genre="Azione", sort="rating")
        self.assertEqual(res["page"], 2)
        self.assertEqual(res["totalPages"], 500)
        self.assertEqual(res["totalResults"], 12000)
        self.assertEqual(len(res["items"]), 1)
        self.assertEqual(res["items"][0]["id"], 550)
        mock_tmdb_get.assert_called_once()
        path, params = mock_tmdb_get.call_args[0]
        self.assertEqual(path, "/discover/movie")
        self.assertEqual(params["page"], 2)
        self.assertEqual(params["sort_by"], "vote_average.desc")
        self.assertEqual(params["with_genres"], "28")

    @patch("main.tmdb_get")
    def test_catalogue_all_interleaves_movie_and_tv(self, mock_tmdb_get):
        def fake_tmdb(path, params):
            if path == "/discover/movie":
                return {
                    "total_pages": 10,
                    "total_results": 200,
                    "results": [
                        {"id": 1, "title": "Film A", "release_date": "2024-01-01", "vote_average": 7.5, "genre_ids": [28]},
                        {"id": 2, "title": "Film B", "release_date": "2023-01-01", "vote_average": 7.0, "genre_ids": [28]},
                    ],
                }
            return {
                "total_pages": 8,
                "total_results": 160,
                "results": [
                    {"id": 10, "name": "Serie A", "first_air_date": "2024-05-01", "vote_average": 8.2, "genre_ids": [10759]},
                ],
            }

        mock_tmdb_get.side_effect = fake_tmdb
        res = main.catalogue(page=1, type="all", genre="Azione", sort="popularity")
        self.assertEqual(res["totalPages"], 10)
        self.assertEqual(res["totalResults"], 360)
        self.assertEqual([i["id"] for i in res["items"]], [1, 10, 2])
        self.assertIn("Azione", res["genres"])

    def test_catalogue_unknown_genre_returns_empty(self):
        res = main.catalogue(page=1, type="movie", genre="NotARealGenre", sort="popularity")
        self.assertEqual(res["items"], [])
        self.assertEqual(res["totalPages"], 0)
        self.assertEqual(res["totalResults"], 0)

    @patch("main.tmdb_get")
    def test_search_respects_language(self, mock_tmdb_get):
        mock_tmdb_get.return_value = {"results": []}

        main.search(q="Fight Club", lang="en")
        mock_tmdb_get.assert_called_with("/search/multi", {"query": "Fight Club", "language": "en-US"})

        main.search(q="La vita è bella", lang="it")
        mock_tmdb_get.assert_called_with(
            "/search/multi", {"query": "La vita è bella", "language": "it-IT"}
        )

    @patch("main.tmdb_get")
    def test_title_and_catalogue_respect_english_language(self, mock_tmdb_get):
        mock_tmdb_get.return_value = {
            "id": 550,
            "title": "Fight Club",
            "overview": "An insomniac office worker...",
            "release_date": "1999-10-15",
            "vote_average": 8.4,
            "genres": [{"id": 18, "name": "Drama"}],
            "credits": {"cast": []},
            "videos": {"results": []},
        }
        detail = main.title("550-movie-fight-club", lang="en")
        self.assertEqual(detail["plot"], "An insomniac office worker...")
        mock_tmdb_get.assert_called_with(
            "/movie/550",
            {
                "append_to_response": "credits,videos,external_ids,recommendations,similar,release_dates,content_ratings",
                "language": "en-US",
            },
        )

        mock_tmdb_get.return_value = {
            "page": 1,
            "total_pages": 1,
            "total_results": 1,
            "results": [
                {
                    "id": 550,
                    "title": "Fight Club",
                    "release_date": "1999-10-15",
                    "vote_average": 8.4,
                    "genre_ids": [28, 18],
                }
            ],
        }
        cat = main.catalogue(page=1, type="movie", genre="Action", sort="popularity", lang="en")
        self.assertIn("Action", cat["genres"])
        self.assertEqual(cat["items"][0]["genres"], ["Action", "Drama"])
        path, params = mock_tmdb_get.call_args[0]
        self.assertEqual(path, "/discover/movie")
        self.assertEqual(params["language"], "en-US")
        self.assertEqual(params["with_genres"], "28")

    @patch("main.tmdb_get")
    def test_detail_from_tmdb_movie_with_collection_and_recommendations(self, mock_tmdb_get):
        mock_tmdb_get.return_value = {
            "id": 999,
            "name": "Dune Collection",
            "parts": [
                {"id": 693134, "title": "Dune: Part Two", "release_date": "2024-02-27", "vote_average": 8.2},
                {"id": 438631, "title": "Dune", "release_date": "2021-09-15", "vote_average": 7.8},
            ],
        }
        data = {
            "id": 438631,
            "title": "Dune",
            "release_date": "2021-09-15",
            "vote_average": 7.8,
            "belongs_to_collection": {"id": 999, "name": "Dune Collection"},
            "genres": [{"id": 878, "name": "Science Fiction"}],
            "credits": {"cast": []},
            "videos": {"results": []},
            "recommendations": {
                "results": [
                    {"id": 438631, "title": "Dune", "poster_path": "/self.jpg"},
                    {"id": 335984, "title": "Blade Runner 2049", "poster_path": "/br.jpg", "release_date": "2017-10-04", "vote_average": 7.6},
                ]
            },
            "similar": {
                "results": [
                    {"id": 335984, "title": "Blade Runner 2049", "poster_path": "/br.jpg"},
                    {"id": 157336, "title": "Interstellar", "poster_path": "/int.jpg", "release_date": "2014-11-05", "vote_average": 8.4},
                ]
            },
        }
        detail = main.detail_from_tmdb(data, "movie", lang="en")
        self.assertIsNotNone(detail["collection"])
        self.assertEqual(detail["collection"]["name"], "Dune Collection")
        self.assertEqual([p["id"] for p in detail["collection"]["parts"]], [438631, 693134])
        self.assertEqual([r["id"] for r in detail["recommendations"]], [335984, 157336])

    def test_player_endpoint_returns_multi_providers(self):
        res = main.player()
        self.assertIn("provider", res)
        self.assertIn("domain", res)
        self.assertIn("enabled", res)
        self.assertIn("providers", res)
        ids = [p["id"] for p in res["providers"]]
        self.assertEqual(ids, ["bingeapi", "vixsrc"])

    @patch("main.verify_hostname_not_private_ip", return_value=True)
    def test_domain_settings_update_and_disable_optional_providers(self, _mock_dns):
        orig_vixsrc = main.get_setting("vixsrc_domain", main.VIXSRC_DOMAIN)
        orig_bingeapi = main.get_setting("bingeapi_domain", main.BINGEAPI_DOMAIN)
        try:
            body = main.DomainSettings(
                vixsrcDomain="vixsrc.to",
                bingeapiDomain="bingeapi.st",
            )
            updated = main.update_domain_settings(body, {"id": 1, "role": "admin"})
            self.assertEqual(updated["bingeapiDomain"], "bingeapi.st")

            disabled = main.DomainSettings(
                vixsrcDomain="vixsrc.to",
                bingeapiDomain="",
            )
            res = main.update_domain_settings(disabled, {"id": 1, "role": "admin"})
            self.assertEqual(res["bingeapiDomain"], "")

            player_cfg = main.player()
            by_id = {p["id"]: p for p in player_cfg["providers"]}
            self.assertTrue(by_id["vixsrc"]["enabled"])
            self.assertFalse(by_id["bingeapi"]["enabled"])
        finally:
            main.set_setting("vixsrc_domain", orig_vixsrc)
            main.set_setting("bingeapi_domain", orig_bingeapi)
            main.configure_domains(
                orig_vixsrc,
                bingeapi_domain=orig_bingeapi,
            )

    def test_summary_includes_plot_and_ita_availability(self):
        orig_movies = set(main._vixsrc_movies)
        try:
            main._vixsrc_movies = {550}
            item = {
                "id": 550,
                "title": "Fight Club",
                "overview": "Un impiegato insonne...",
                "release_date": "1999-10-15",
                "vote_average": 8.4,
            }
            summary = main.summary_from_tmdb(item, default_type="movie")
            self.assertEqual(summary["plot"], "Un impiegato insonne...")
            self.assertTrue(summary["itaAvailable"])

            other = main.summary_from_tmdb({**item, "id": 999999}, default_type="movie")
            self.assertFalse(other["itaAvailable"])
        finally:
            main._vixsrc_movies = orig_movies

    @patch("main.tmdb_get")
    def test_detail_rich_metadata_and_episode_stills(self, mock_tmdb_get):
        mock_tmdb_get.return_value = {
            "season_number": 1,
            "episodes": [
                {
                    "id": 101,
                    "episode_number": 1,
                    "name": "Pilot",
                    "overview": "Intro",
                    "runtime": 58,
                    "still_path": "/still1.jpg",
                    "air_date": "2008-01-20",
                    "vote_average": 8.54,
                }
            ],
        }
        future_date = "2099-06-15"
        tv_data = {
            "id": 1396,
            "name": "Breaking Bad",
            "original_name": "Breaking Bad",
            "tagline": "Change the equation.",
            "first_air_date": "2008-01-20",
            "vote_average": 8.9,
            "overview": "Chemistry teacher...",
            "status": "Returning Series",
            "original_language": "en",
            "origin_country": ["US"],
            "networks": [{"name": "AMC"}],
            "production_companies": [{"name": "Sony Pictures Television"}],
            "number_of_seasons": 5,
            "number_of_episodes": 62,
            "next_episode_to_air": {
                "season_number": 6,
                "episode_number": 1,
                "name": "Bonus",
                "air_date": future_date,
            },
            "content_ratings": {
                "results": [
                    {"iso_3166_1": "US", "rating": "TV-MA"},
                    {"iso_3166_1": "IT", "rating": "VM14"},
                ]
            },
            "genres": [{"id": 18, "name": "Dramma"}],
            "seasons": [{"season_number": 1, "name": "Stagione 1"}],
            "credits": {"cast": []},
            "videos": {
                "results": [
                    {"site": "YouTube", "type": "Teaser", "key": "teaser1", "name": "Teaser", "official": True},
                    {"site": "YouTube", "type": "Trailer", "key": "trailer1", "name": "Official Trailer", "official": True},
                ]
            },
        }
        detail = main.detail_from_tmdb(tv_data, "tv", lang="it")
        self.assertEqual(detail["tagline"], "Change the equation.")
        self.assertEqual(detail["certification"], "VM14")
        self.assertEqual(detail["studios"], ["AMC", "Sony Pictures Television"])
        self.assertEqual(detail["originalLanguage"], "en")
        self.assertEqual(detail["originCountries"], ["US"])
        self.assertEqual(detail["episodesCount"], 62)
        self.assertEqual(detail["tvStatus"], "Returning Series")
        self.assertIsNotNone(detail["nextEpisodeToAir"])
        self.assertEqual(detail["nextEpisodeToAir"]["season"], 6)
        self.assertEqual(detail["trailerUrl"], "https://www.youtube.com/watch?v=trailer1")
        self.assertEqual(len(detail["trailers"]), 2)
        ep = detail["seasons"][0]["episodes"][0]
        self.assertEqual(ep["stillUrl"], "https://image.tmdb.org/t/p/w500/still1.jpg")
        self.assertEqual(ep["airDate"], "2008-01-20")
        self.assertEqual(ep["score"], 8.5)

    @patch("main.tmdb_get")
    def test_top_rated_and_search_people_and_catalogue_filters(self, mock_tmdb_get):
        def fake_tmdb(path, params):
            if path == "/movie/top_rated":
                return {
                    "results": [
                        {"id": 278, "title": "The Shawshank Redemption", "poster_path": "/p1.jpg", "release_date": "1994-09-23", "vote_average": 8.7}
                    ]
                }
            if path == "/tv/top_rated":
                return {
                    "results": [
                        {"id": 1396, "name": "Breaking Bad", "poster_path": "/p2.jpg", "first_air_date": "2008-01-20", "vote_average": 8.9}
                    ]
                }
            if path == "/search/person":
                return {
                    "results": [
                        {
                            "id": 525,
                            "name": "Christopher Nolan",
                            "known_for_department": "Directing",
                            "profile_path": "/nolan.jpg",
                            "known_for": [{"title": "Inception"}, {"title": "Interstellar"}],
                        }
                    ]
                }
            if path == "/discover/movie":
                return {
                    "total_pages": 2,
                    "total_results": 25,
                    "results": [
                        {"id": 550, "title": "Fight Club", "release_date": "1999-10-15", "vote_average": 8.4},
                        {"id": 680, "title": "Pulp Fiction", "release_date": "1994-10-14", "vote_average": 8.5},
                    ],
                }
            return {"results": []}

        mock_tmdb_get.side_effect = fake_tmdb
        top = main.top_rated(lang="it", type="all")
        self.assertEqual([t["id"] for t in top], [278, 1396])

        people = main.search_people(q="Nolan", lang="it")
        self.assertEqual(len(people), 1)
        self.assertEqual(people[0]["name"], "Christopher Nolan")
        self.assertEqual(people[0]["knownFor"], ["Inception", "Interstellar"])

        orig_movies = set(main._vixsrc_movies)
        try:
            main._vixsrc_movies = {550}
            cat = main.catalogue(
                page=1,
                type="movie",
                genre=None,
                sort="popularity",
                lang="it",
                min_score=8.0,
                decade="1990s",
                ita_only=True,
            )
            self.assertEqual([i["id"] for i in cat["items"]], [550])
            _, params = mock_tmdb_get.call_args[0]
            self.assertEqual(params["vote_average.gte"], 8.0)
            self.assertEqual(params["primary_release_date.gte"], "1990-01-01")
            self.assertEqual(params["primary_release_date.lte"], "1999-12-31")
        finally:
            main._vixsrc_movies = orig_movies


if __name__ == "__main__":
    unittest.main()

