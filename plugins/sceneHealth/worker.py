"""Outbound-only desktop worker. Media stays on the mounted filesystem."""

import argparse
import concurrent.futures
import json
import os
import shutil
import threading
import time
import urllib.request
from pathlib import Path, PurePosixPath
from urllib.parse import urlsplit

from scanner import LEVELS, Stopped, check


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


class Client:
    def __init__(self, url, key, root, gpu):
        endpoint = urlsplit(url)
        if (
            endpoint.scheme not in ("http", "https")
            or not endpoint.hostname
            or endpoint.username
        ):
            raise ValueError("Set STASH_URL to the Stash base URL")
        if (
            endpoint.scheme == "http"
            and endpoint.hostname not in ("localhost", "127.0.0.1", "::1")
            and key
        ):
            raise ValueError("Use HTTPS or a local tunnel when sending a Stash key")
        self.url = url.rstrip("/") + "/graphql"
        self.headers = {"Content-Type": "application/json"}
        if key:
            self.headers["ApiKey"] = key
        self.opener = urllib.request.build_opener(NoRedirect())
        self.root = root
        self.gpu = gpu

    def __call__(self, mode, **values):
        payload = {
            "query": 'mutation($a:Map){runPluginOperation(plugin_id:"sceneHealth",args:$a)}',
            "variables": {
                "a": {"mode": mode, "root": self.root, "gpu": self.gpu, **values}
            },
        }
        req = urllib.request.Request(
            self.url, json.dumps(payload).encode(), self.headers
        )
        with self.opener.open(req, timeout=12) as response:
            body = json.load(response)
        if body.get("errors"):
            raise RuntimeError(body["errors"][0]["message"])
        data = body["data"]["runPluginOperation"]
        if not isinstance(data, dict):
            raise TypeError("Unexpected response. Check Scene Health version on Stash")
        return data


def local_path(folder, root, path):
    rel = PurePosixPath(path).relative_to(root)
    if ".." in rel.parts:
        raise ValueError("Unsafe relative path")
    candidate = folder.joinpath(*rel.parts).resolve(strict=True)
    if not candidate.is_relative_to(folder) or not candidate.is_file():
        raise ValueError("Not a regular file under the mapped folder")
    return candidate


def run_job(job, folder, root, threads, gpu, stop):
    try:
        path = local_path(folder, root, job["path"])
        s = path.stat()
        if not job["stamp"] or job["level"] not in LEVELS:
            raise ValueError("Missing server file or scan level")
        size, mtime, _ = map(int, job["stamp"].split(":"))
        if size != s.st_size or abs(mtime - s.st_mtime_ns) > 1_000_000:
            raise ValueError("Desktop size or modification time differs from Stash")
        result = check(path, job["level"], threads, stop, gpu=gpu)
        after = path.stat()
        if (s.st_size, s.st_mtime_ns, s.st_ino) != (
            after.st_size,
            after.st_mtime_ns,
            after.st_ino,
        ):
            raise ValueError("File changed on desktop")
        return result
    except Stopped:
        raise
    except (OSError, ValueError, KeyError) as exc:
        return {"status": "unchecked", "detail": str(exc)[:500]}


def heartbeat(client, token, closing):
    last = time.monotonic()

    def cancelled():
        nonlocal last
        if closing.is_set():
            return True
        if time.monotonic() - last >= 10:
            try:
                accepted = client("renew", token=token)["accepted"]
            except (OSError, ValueError, KeyError) as exc:
                raise RuntimeError("Could not renew lease") from exc
            if not accepted:
                raise Stopped()
            last = time.monotonic()
        return False

    return cancelled


def slot(client, folder, threads, closing):
    device = folder.stat().st_dev
    while not closing.is_set():
        try:
            if folder.stat().st_dev != device:
                raise RuntimeError("Media mount changed, restart worker")
            job = client("claim")
            if job.get("idle"):
                closing.wait(8)
                continue
            token = job["token"]
            print("Checking", job["level"], job["path"], flush=True)
            result = run_job(
                job,
                folder,
                client.root,
                threads,
                client.gpu,
                heartbeat(client, token, closing),
            )
            if closing.is_set():
                break
            accepted = client("finish", token=token, result=result)["accepted"]
            print(result["status"] if accepted else "Lease ended", flush=True)
        except Stopped:
            continue
        except (OSError, RuntimeError, ValueError, KeyError, TypeError) as exc:
            print(f"Connection issue · {exc} · retrying", flush=True)
            closing.wait(10)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", required=True, help="Server path, e.g. /media")
    parser.add_argument(
        "--folder", type=Path, required=True, help="Matching local mount"
    )
    parser.add_argument("--gpu", action="store_true")
    parser.add_argument("--workers", type=int, choices=range(1, 5), default=1)
    parser.add_argument("--threads", type=int, choices=range(1, 17), default=2)
    args = parser.parse_args()
    if not all(shutil.which(tool) for tool in ("ffmpeg", "ffprobe")):
        parser.error("Install ffmpeg and ffprobe first")
    folder = args.folder.resolve()
    root = PurePosixPath(args.root)
    if (
        not folder.is_dir()
        or folder == Path("/")
        or not root.is_absolute()
        or ".." in root.parts
    ):
        parser.error("Map an absolute Stash root to a local media directory")
    if not any(folder.iterdir()):
        parser.error("The mapped folder is empty. Check that the share is mounted.")
    try:
        client = Client(
            os.getenv("STASH_URL", ""), os.getenv("STASH_API_KEY"), str(root), args.gpu
        )
    except ValueError as exc:
        parser.error(str(exc))
    print(f"Desktop worker · {root} → {folder} · Ctrl+C to stop", flush=True)
    closing = threading.Event()
    with concurrent.futures.ThreadPoolExecutor(args.workers) as pool:
        slots = [
            pool.submit(slot, client, folder, args.threads, closing)
            for _ in range(args.workers)
        ]
        try:
            while not closing.wait(1):
                for future in slots:
                    if future.done():
                        future.result()
        except KeyboardInterrupt:
            pass
        finally:
            closing.set()


if __name__ == "__main__":
    main()
