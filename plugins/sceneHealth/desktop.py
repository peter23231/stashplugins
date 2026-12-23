"""Run standalone checks on a mounted directory, or enqueue a scheduled Stash job."""

import argparse
import contextlib
import hashlib
import json
import os
import sys
import urllib.request
from pathlib import Path

import backend
import stash_config
from scanner import LEVELS


def enqueue(mode):
    url, headers, opener = stash_config.connection(*stash_config.load())
    payload = {
        "query": 'mutation($a:Map){runPluginTask(plugin_id:"sceneHealth",description:"Scene Health",args_map:$a)}',
        "variables": {"a": {"mode": mode}},
    }
    request = urllib.request.Request(url, json.dumps(payload).encode(), headers)
    with opener.open(request, timeout=30) as response:
        result = json.load(response)
    if result.get("errors"):
        raise RuntimeError(result["errors"])
    print("Queued", result["data"]["runPluginTask"])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    target = parser.add_mutually_exclusive_group(required=True)
    target.add_argument(
        "--submit",
        action="store_true",
        help="Queue on Stash using the Scene Health config file",
    )
    target.add_argument(
        "--folder", type=Path, help="Scan locally and print one JSON record per video"
    )
    parser.add_argument("--mode", choices=LEVELS, default="smart")
    parser.add_argument(
        "--gpu",
        action="store_true",
        help="Try FFmpeg hardware acceleration locally, retry errors on CPU",
    )
    parser.add_argument("--threads", type=int, default=2)
    parser.add_argument("--workers", type=int, default=1)
    args = parser.parse_args()
    if args.submit:
        if args.gpu:
            parser.error("--gpu is for local scans")
        try:
            return enqueue(args.mode)
        except ValueError as exc:
            parser.error(str(exc))
    root = args.folder.resolve(strict=True)
    if not root.is_dir():
        parser.error("Expected a directory")
    cache = Path(os.environ.get("XDG_CACHE_HOME") or Path.home() / ".cache")
    backend.DATA = cache / "sceneHealth" / hashlib.sha256(os.fsencode(root)).hexdigest()
    general = {
        "stashes": [{"path": str(root), "excludeVideo": False}],
        "excludes": [],
        "videoExtensions": [
            "mp4",
            "m4v",
            "mov",
            "avi",
            "mkv",
            "webm",
            "mpg",
            "mpeg",
            "ts",
            "m2ts",
            "wmv",
            "flv",
            "asf",
            "divx",
            "ogv",
            "3gp",
            "vob",
            "mts",
        ],
    }
    settings = {"discover": True, "threads": args.threads, "workers": args.workers}

    def local(query, **kw):
        if query == backend.CONFIG:
            return {
                "configuration": {
                    "plugins": {"sceneHealth": settings},
                    "general": general,
                }
            }
        return {"findScenes": {"count": 0, "scenes": []}}

    result = backend.handle({"args": {"mode": args.mode}}, query=local, gpu=args.gpu)
    print(result, file=sys.stderr)
    with contextlib.closing(backend.connect()) as db:
        for row in db.execute("SELECT * FROM files ORDER BY path"):
            print(json.dumps(backend.public_row(row)))


if __name__ == "__main__":
    main()
