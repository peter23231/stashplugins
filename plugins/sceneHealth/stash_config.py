"""Shared connection settings for the two desktop entry points."""

import configparser
import os
import urllib.request
from pathlib import Path
from urllib.parse import urlsplit


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def load():
    base = Path(os.getenv("XDG_CONFIG_HOME") or Path.home() / ".config")
    path = base / "sceneHealth" / "config.ini"
    cfg = configparser.ConfigParser(interpolation=None)
    try:
        with path.open(encoding="utf-8") as stream:
            cfg.read_file(stream)
    except FileNotFoundError:
        url = os.getenv("STASH_URL", "").rstrip("/")
        if url:
            return url, os.getenv("STASH_API_KEY", "")
    except (OSError, configparser.Error, UnicodeError):
        raise ValueError(
            f"Cannot read {path}. Check permissions and INI syntax."
        ) from None

    url = cfg.get("stash", "url", fallback="").rstrip("/")
    key = cfg.get("stash", "api_key", fallback="")
    if not url:
        raise ValueError(f"Set url under [stash] in {path}")
    return url, key


def connection(url, key):
    endpoint = urlsplit(url)
    if (
        endpoint.scheme not in ("http", "https")
        or not endpoint.hostname
        or endpoint.username is not None
        or endpoint.query
        or endpoint.fragment
    ):
        raise ValueError(
            "Use the Stash base URL without credentials or query parameters"
        )
    if (
        endpoint.scheme == "http"
        and endpoint.hostname not in ("localhost", "127.0.0.1", "::1")
        and key
    ):
        raise ValueError("Use HTTPS or a local tunnel when sending a Stash key")
    headers = {"Content-Type": "application/json"}
    if key:
        headers["ApiKey"] = key
    return (
        url.rstrip("/") + "/graphql",
        headers,
        urllib.request.build_opener(NoRedirect()),
    )
