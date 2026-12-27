"""Outbound-only desktop worker. Media stays on the mounted filesystem."""

import argparse
import concurrent.futures
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path, PurePosixPath
from urllib.parse import urlsplit

import stash_config
from scanner import LEVELS, VERSION, Stopped, check


class AuthenticationError(Exception):
    pass


class Client:
    def __init__(self, url, key, root, gpu):
        self.url, self.headers, self.opener = stash_config.connection(url, key)
        self.root = root
        self.gpu = gpu

    def __call__(self, mode, **values):
        payload = {
            "query": 'mutation($a:Map){runPluginOperation(plugin_id:"sceneHealth",args:$a)}',
            "variables": {
                "a": {
                    "mode": mode,
                    "root": self.root,
                    "gpu": self.gpu,
                    "version": VERSION,
                    **values,
                }
            },
        }
        req = urllib.request.Request(
            self.url, json.dumps(payload).encode(), self.headers
        )
        try:
            with self.opener.open(req, timeout=12) as response:
                body = json.load(response)
        except urllib.error.HTTPError as exc:
            if exc.code in (401, 403):
                raise AuthenticationError(
                    f"Stash rejected the worker (HTTP {exc.code}). Check url and api_key in sceneHealth/config.ini."
                ) from None
            raise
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


def run_job(job, folder, root, threads, gpu, stop, *, smb=False):
    try:
        path = local_path(folder, root, job["path"])
        s = path.stat()
        if not job["stamp"] or job["level"] not in LEVELS:
            raise ValueError("Missing server file or scan level")
        size, mtime, _ = map(int, job["stamp"].split(":"))
        if size != s.st_size:
            raise ValueError("Desktop file size differs from Stash")
        # KIOFuse exposes SMB mtimes truncated to seconds. Require the exact
        # truncated value, not a wider tolerance that crosses second boundaries.
        if smb and s.st_mtime_ns % 1_000_000_000 == 0:
            matches = mtime // 1_000_000_000 == s.st_mtime_ns // 1_000_000_000
        else:
            matches = abs(mtime - s.st_mtime_ns) <= 1_000_000
        if not matches:
            raise ValueError("Desktop modification time differs from Stash")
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


def check_one():
    """Child process. A blocked stat/open/read must not block lease renewals."""
    params = json.load(sys.stdin)
    last = 0

    def pulse():
        nonlocal last
        now = time.monotonic()
        if now - last > 5:
            print(flush=True)
            last = now
        return False

    params["folder"] = Path(params["folder"])
    result = run_job(**params, stop=pulse)
    print(json.dumps(result), flush=True)


def isolated_check(job, folder, root, threads, gpu, stop, smb=False, stall=90):
    # No network credentials or lease tokens in the child input.
    params = {
        "job": {k: job.get(k) for k in ("path", "stamp", "level")},
        "folder": str(folder),
        "root": root,
        "threads": threads,
        "gpu": gpu,
        "smb": smb,
    }
    with tempfile.TemporaryFile() as output:
        proc = subprocess.Popen(
            [sys.executable, "-B", __file__, "--check-one"],
            start_new_session=True,
            stdin=subprocess.PIPE,
            stdout=output,
            env={k: v for k, v in os.environ.items() if k != "STASH_API_KEY"},
        )
        try:
            with proc.stdin:
                proc.stdin.write(json.dumps(params).encode())
            last = time.monotonic()
            size = 0
            while proc.poll() is None:
                if stop():
                    raise Stopped()
                if output.tell() != size:
                    size = output.tell()
                    last = time.monotonic()
                if time.monotonic() - last > stall:
                    return {
                        "status": "unchecked",
                        "detail": "Desktop file access stalled. Retry on Stash server.",
                    }
                time.sleep(0.25)
            if proc.returncode:
                return {
                    "status": "unchecked",
                    "detail": f"Desktop check exited with code {proc.returncode}",
                }
            output.seek(0)
            return json.load(output)
        finally:
            if proc.poll() is None:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                try:
                    proc.wait(timeout=1)
                except subprocess.TimeoutExpired:
                    # A FUSE request can remain in kernel I/O until the mount responds.
                    threading.Thread(target=proc.wait, daemon=True).start()


def slot(client, folder, threads, closing, smb=False):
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
            result = isolated_check(
                job,
                folder,
                client.root,
                threads,
                client.gpu,
                heartbeat(client, token, closing),
                smb=smb,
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


def resolve_folder(value):
    """Keep SMB URLs intact until KDE resolves them to a local FUSE path."""
    if "://" not in value:
        return Path(value).expanduser().resolve(strict=True)
    url = urlsplit(value)
    if url.scheme != "smb" or not url.hostname or not url.path.strip("/"):
        raise ValueError("Use a local directory or smb://server/share/")
    if url.username is not None or url.password is not None:
        raise ValueError("Sign in using Dolphin instead of embedding SMB credentials")
    tool = shutil.which("qdbus6") or shutil.which("qdbus")
    if not tool:
        raise ValueError(
            "SMB URLs need KDE KIOFuse and qdbus6. Alternatively pass a mounted directory."
        )
    try:
        mounted = subprocess.run(
            [
                tool,
                "org.kde.KIOFuse",
                "/org/kde/KIOFuse",
                "org.kde.KIOFuse.VFS.mountUrl",
                value,
            ],
            capture_output=True,
            text=True,
            check=True,
            timeout=60,
        ).stdout.strip()
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as exc:
        raise ValueError(
            "KIOFuse could not mount the share. Open it in Dolphin, sign in and retry."
        ) from exc
    if not Path(mounted).is_absolute():
        raise ValueError("KIOFuse did not return a local path")
    return Path(mounted).resolve(strict=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", required=True, help="Server path, e.g. /media")
    parser.add_argument(
        "--folder", required=True, help="Local directory or KDE smb://server/share/"
    )
    parser.add_argument("--gpu", action="store_true")
    parser.add_argument("--workers", type=int, choices=range(1, 5), default=1)
    parser.add_argument("--threads", type=int, choices=range(1, 17), default=2)
    args = parser.parse_args()
    if not all(shutil.which(tool) for tool in ("ffmpeg", "ffprobe")):
        parser.error("Install ffmpeg and ffprobe first")
    try:
        folder = resolve_folder(args.folder)
        if not folder.is_dir() or not any(folder.iterdir()):
            parser.error("The mapped folder is missing or empty. Check the share.")
    except (OSError, ValueError) as exc:
        parser.error(str(exc))
    root = PurePosixPath(args.root)
    if folder == Path("/") or not root.is_absolute() or ".." in root.parts:
        parser.error("Map an absolute Stash root to a local media directory")
    try:
        client = Client(*stash_config.load(), str(root), args.gpu)
    except ValueError as exc:
        parser.error(str(exc))
    print(f"Desktop worker · {root} → {folder} · Ctrl+C to stop", flush=True)
    closing = threading.Event()
    with concurrent.futures.ThreadPoolExecutor(args.workers) as pool:
        slots = [
            pool.submit(
                slot,
                client,
                folder,
                args.threads,
                closing,
                args.folder.lower().startswith("smb://"),
            )
            for _ in range(args.workers)
        ]
        try:
            while not closing.wait(1):
                for future in slots:
                    if future.done():
                        future.result()
        except AuthenticationError as exc:
            parser.error(str(exc))
        except KeyboardInterrupt:
            pass
        finally:
            closing.set()


if __name__ == "__main__":
    if sys.argv[1:] == ["--check-one"]:
        check_one()
    else:
        main()
