#!/usr/bin/env python3
"""
BounceX Manager Server
Run with:  python manager.py
Opens the manager page automatically.
"""

import io
import json
import os
import re
import shutil
import struct
import sys
import tempfile
import threading
import zipfile
from http.server import HTTPServer, SimpleHTTPRequestHandler
from pathlib import Path
from socketserver import ThreadingMixIn
from urllib.parse import unquote, urlparse

import ossm_relay

ROOT = Path(__file__).parent.parent.resolve()   # scripts/ → project root
APP_DIR = ROOT / "app"
VIDEO_BASE = ROOT / "videos"
PLAYLIST_BASE = ROOT / "playlists"

# Read ports from the shared config file
_config_path = ROOT / "config.json"
with open(_config_path, "r", encoding="utf-8") as _f:
    _config = json.load(_f)
PORT = _config["managerPort"]
HTTP_PORT = _config["httpPort"]
OSSM_PORT = _config.get("ossmPort", 8008)
MANAGER_URL = f"http://localhost:{PORT}/manager.html"

# Increments on every write operation so the main site can detect changes
_version = 0

def bump_version():
    global _version
    _version += 1
    # Every library write: refresh the duration cache shortly afterwards
    # (debounced, off the request thread).
    _refresh_durations_soon()


# ── JSON helpers ───────────────────────────────────────────────────────────────
def _read_body(rfile, content_length, chunk_size=1 * 1024 * 1024):
    """Read request body in chunks — avoids macOS EINVAL on large reads."""
    chunks = []
    remaining = content_length
    while remaining > 0:
        chunk = rfile.read(min(chunk_size, remaining))
        if not chunk:
            break
        chunks.append(chunk)
        remaining -= len(chunk)
    return b''.join(chunks)

def read_json(path: Path):
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def write_json(path: Path, data):
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2, ensure_ascii=False)


def _synthesize_meta(folder_id: str, folder: Path) -> dict:
    """
    Build a minimal meta dict by scanning the folder when meta.json is absent.
    Tries common naming conventions (folder-name.mp4 / .bx / thumb.jpg).
    """
    meta: dict = {"title": folder_id}

    # Video file — try <folder>.mp4 then any .mp4 / .webm in the dir
    for ext in (".mp4", ".webm", ".mkv", ".mov"):
        if (folder / (folder_id + ext)).exists():
            meta["videoFile"] = folder_id + ext
            break
    if "videoFile" not in meta:
        for f in sorted(folder.iterdir()):
            if f.suffix.lower() in (".mp4", ".webm", ".mkv", ".mov"):
                meta["videoFile"] = f.name
                break

    # BX file — try <folder>.bx then any .bx in the dir
    bx_name = None
    if (folder / (folder_id + ".bx")).exists():
        bx_name = folder_id + ".bx"
    else:
        for f in sorted(folder.iterdir()):
            if f.suffix.lower() == ".bx":
                bx_name = f.name
                break
    if bx_name:
        meta["bxFiles"] = [{"label": "Default", "file": bx_name}]

    # Thumbnail
    for thumb in ("thumb.jpg", "thumb.png", folder_id + ".jpg", folder_id + ".png"):
        if (folder / thumb).exists():
            meta["thumbnail"] = thumb
            break

    return meta


# ── API: list videos ───────────────────────────────────────────────────────────

def api_videos():
    manifest_path = VIDEO_BASE / "manifest.json"
    if not manifest_path.exists():
        return {"error": "videos/manifest.json not found"}, 404
    manifest = read_json(manifest_path)
    results = []
    for folder_id in manifest:
        folder = VIDEO_BASE / folder_id
        meta_path = folder / "meta.json"
        errors = []
        warnings = []

        if not meta_path.exists():
            # meta.json is optional — synthesise from folder contents instead
            if not folder.exists():
                errors.append("video folder missing")
                results.append({"_folder": folder_id, "_errors": errors, "_warnings": warnings})
                continue
            meta = _synthesize_meta(folder_id, folder)
            meta["_folder"] = folder_id
            meta["_synthesized"] = True
            warnings.append("meta.json missing")
        else:
            try:
                meta = read_json(meta_path)
            except Exception as e:
                errors.append(f"meta.json unreadable: {e}")
                results.append({"_folder": folder_id, "_errors": errors, "_warnings": warnings})
                continue
            meta["_folder"] = folder_id

        # Video file — normalise missing to <folder>.mp4 by convention
        if not meta.get("videoFile"):
            meta["videoFile"] = folder_id + ".mp4"
        video_file = meta["videoFile"]
        if not (folder / video_file).exists():
            warnings.append(f"video file missing: {video_file}")

        # Required: bx path file — normalise legacy bxFile so only bxFiles is checked
        if not meta.get("bxFiles") and meta.get("bxFile"):
            meta["bxFiles"] = [{"label": "Default", "file": meta["bxFile"]}]

        bx_files = meta.get("bxFiles")
        if bx_files and isinstance(bx_files, list) and len(bx_files) > 0:
            bx_ref = bx_files[0].get("file") if isinstance(bx_files[0], dict) else None
            if not bx_ref:
                errors.append("bxFiles[0].file not set in meta.json")
            elif not (folder / bx_ref).exists():
                errors.append(f"bx file missing: {bx_ref}")
        else:
            errors.append("no bxFiles set in meta.json")

        # Optional: thumbnail
        thumbnail = meta.get("thumbnail")
        if not thumbnail:
            warnings.append("no thumbnail set")
        elif not (folder / thumbnail).exists():
            warnings.append(f"thumbnail missing: {thumbnail}")

        meta["_errors"]   = errors
        meta["_warnings"] = warnings
        results.append(meta)
    return results, 200


# ── API: list playlists ────────────────────────────────────────────────────────

def api_playlists():
    manifest_path = PLAYLIST_BASE / "manifest.json"
    if not manifest_path.exists():
        return {"error": "playlists/manifest.json not found"}, 404
    manifest = read_json(manifest_path)
    results = []
    for pl_id in manifest:
        folder = PLAYLIST_BASE / pl_id
        pl_path = folder / "meta.json"
        errors = []
        warnings = []

        if not pl_path.exists():
            errors.append("meta.json missing")
            results.append({"_id": pl_id, "_errors": errors, "_warnings": warnings})
            continue

        try:
            data = read_json(pl_path)
        except Exception as e:
            errors.append(f"meta.json unreadable: {e}")
            results.append({"_id": pl_id, "_errors": errors, "_warnings": warnings})
            continue

        data["_id"] = pl_id

        # Optional: thumbnail
        thumbnail = data.get("thumbnail")
        if not thumbnail:
            warnings.append("no thumbnail set")
        elif not (folder / thumbnail).exists():
            warnings.append(f"thumbnail missing: {thumbnail}")

        data["_errors"]   = errors
        data["_warnings"] = warnings
        results.append(data)
    return results, 200


# ── API: import zip ────────────────────────────────────────────────────────────

def api_import(handler):
    content_length = int(handler.headers.get("Content-Length", 0))

    if content_length == 0:
        return {"error": "Empty request body"}, 400

    zip_bytes = _read_body(handler.rfile, content_length)

    if not zipfile.is_zipfile(io.BytesIO(zip_bytes)):
        return {"error": "Uploaded file is not a valid zip archive"}, 400

    added_videos = []
    added_playlists = []
    skipped = []

    with tempfile.TemporaryDirectory() as tmp:
        tmp_path = Path(tmp)

        with zipfile.ZipFile(io.BytesIO(zip_bytes)) as zf:
            zf.extractall(tmp_path)

        # ── Collect candidate folders from the zip ──────────────────────────
        # Support both flat layout (videos/Foo/) and a single top-level wrapper
        # (MyPack/videos/Foo/).  We just search for any directory named
        # "videos" or "playlists" anywhere in the extracted tree.

        def find_section_dirs(section: str) -> list[Path]:
            """Return all direct-child folders inside every '<section>/' dir found."""
            # Only <root>/<section> or <root>/<wrapper>/<section> — a deeper
            # search would also grab a folder that merely happens to be named
            # "videos" inside someone's video package.
            candidates = [tmp_path / section] + [
                d / section for d in sorted(tmp_path.iterdir()) if d.is_dir()
            ]
            results = []
            for section_dir in candidates:
                if section_dir.is_dir():
                    results.extend(
                        p for p in section_dir.iterdir() if p.is_dir()
                    )
            return results

        # ── Videos ─────────────────────────────────────────────────────────
        video_manifest_path = VIDEO_BASE / "manifest.json"
        if video_manifest_path.exists():
            video_manifest = read_json(video_manifest_path)
        else:
            VIDEO_BASE.mkdir(parents=True, exist_ok=True)
            video_manifest = []

        for src_folder in find_section_dirs("videos"):
            folder_id = src_folder.name
            dest = VIDEO_BASE / folder_id
            if folder_id in video_manifest:
                skipped.append({"id": folder_id, "type": "video", "reason": "already in manifest"})
                continue
            if dest.exists():
                skipped.append({"id": folder_id, "type": "video", "reason": "folder already exists"})
                continue
            shutil.copytree(src_folder, dest)
            added_videos.append(folder_id)

        if added_videos:
            new_manifest = added_videos + video_manifest
            write_json(video_manifest_path, new_manifest)
            bump_version()

        # ── Playlists ───────────────────────────────────────────────────────
        playlist_manifest_path = PLAYLIST_BASE / "manifest.json"
        if playlist_manifest_path.exists():
            playlist_manifest = read_json(playlist_manifest_path)
        else:
            PLAYLIST_BASE.mkdir(parents=True, exist_ok=True)
            playlist_manifest = []

        for src_folder in find_section_dirs("playlists"):
            folder_id = src_folder.name
            dest = PLAYLIST_BASE / folder_id
            if folder_id in playlist_manifest:
                skipped.append({"id": folder_id, "type": "playlist", "reason": "already in manifest"})
                continue
            if dest.exists():
                skipped.append({"id": folder_id, "type": "playlist", "reason": "folder already exists"})
                continue
            shutil.copytree(src_folder, dest)
            added_playlists.append(folder_id)

        if added_playlists:
            new_manifest = added_playlists + playlist_manifest
            write_json(playlist_manifest_path, new_manifest)
            bump_version()

    return {
        "added_videos": added_videos,
        "added_playlists": added_playlists,
        "skipped": skipped,
    }, 200


# ── API: delete video ──────────────────────────────────────────────────────────

def api_delete_video(folder_id: str):
    if not folder_id or "/" in folder_id or "\\" in folder_id or folder_id in (".", ".."):
        return {"error": "Invalid folder id"}, 400

    manifest_path = VIDEO_BASE / "manifest.json"
    if not manifest_path.exists():
        return {"error": "videos/manifest.json not found"}, 404

    manifest = read_json(manifest_path)
    if folder_id not in manifest:
        return {"error": f'"{folder_id}" not found in manifest'}, 404

    folder_path = VIDEO_BASE / folder_id
    if folder_path.exists():
        shutil.rmtree(folder_path)

    manifest.remove(folder_id)
    write_json(manifest_path, manifest)
    bump_version()
    _update_playlist_refs(folder_id, None)
    return {"deleted": folder_id, "type": "video"}, 200


# ── API: delete playlist ───────────────────────────────────────────────────────

def api_delete_playlist(folder_id: str):
    if not folder_id or "/" in folder_id or "\\" in folder_id or folder_id in (".", ".."):
        return {"error": "Invalid folder id"}, 400

    manifest_path = PLAYLIST_BASE / "manifest.json"
    if not manifest_path.exists():
        return {"error": "playlists/manifest.json not found"}, 404

    manifest = read_json(manifest_path)
    if folder_id not in manifest:
        return {"error": f'"{folder_id}" not found in manifest'}, 404

    folder_path = PLAYLIST_BASE / folder_id
    if folder_path.exists():
        shutil.rmtree(folder_path)

    manifest.remove(folder_id)
    write_json(manifest_path, manifest)
    bump_version()
    return {"deleted": folder_id, "type": "playlist"}, 200


# ── Playlist reference upkeep ──────────────────────────────────────────────────

def _update_playlist_refs(old_id: str, new_id=None):
    """
    Keep playlists consistent when a video folder is renamed (new_id given) or
    deleted (new_id None): rewrite/remove its entry in every playlist and
    refresh each affected playlist's total duration.
    """
    manifest_path = PLAYLIST_BASE / "manifest.json"
    if not manifest_path.exists():
        return
    changed_any = False
    for pl_id in read_json(manifest_path):
        meta_path = PLAYLIST_BASE / pl_id / "meta.json"
        try:
            meta = read_json(meta_path)
        except Exception:
            continue
        vids = meta.get("videos")
        if not isinstance(vids, list):
            continue
        out, changed = [], False
        for e in vids:
            vid = e if isinstance(e, str) else (e.get("id") or e.get("videoId"))
            if vid != old_id:
                out.append(e)
                continue
            changed = True
            if new_id is None:
                continue
            if isinstance(e, str):
                out.append(new_id)
            else:
                e = dict(e)
                e["id" if "id" in e else "videoId"] = new_id
                out.append(e)
        if changed:
            meta["videos"] = out
            meta["totalDurationSecs"] = round(_tally_playlist_duration(out), 3)
            write_json(meta_path, meta)
            changed_any = True
    if changed_any:
        bump_version()


# ── API: bulk delete + prune ───────────────────────────────────────────────────

def _valid_id(x) -> bool:
    return isinstance(x, str) and bool(x) and "/" not in x and "\\" not in x and x not in (".", "..")


def _read_json_body(handler):
    content_length = int(handler.headers.get("Content-Length", 0))
    if content_length == 0:
        return None, ({"error": "Empty request body"}, 400)
    raw = _read_body(handler.rfile, content_length)
    try:
        return json.loads(raw), None
    except json.JSONDecodeError as e:
        return None, ({"error": f"Invalid JSON: {e}"}, 400)


def _delete_entries(base: Path, ids: list):
    """
    Delete several folders and drop them from base/manifest.json with a single
    manifest write. Returns (deleted, failed) where failed = [{id, reason}].
    """
    manifest_path = base / "manifest.json"
    manifest = read_json(manifest_path) if manifest_path.exists() else []
    deleted, failed = [], []
    for fid in ids:
        if not _valid_id(fid):
            failed.append({"id": str(fid), "reason": "invalid id"})
            continue
        if fid not in manifest:
            failed.append({"id": fid, "reason": "not in manifest"})
            continue
        folder = base / fid
        try:
            if folder.exists():
                shutil.rmtree(folder)
            deleted.append(fid)
        except OSError as e:
            failed.append({"id": fid, "reason": str(e)})
    if deleted:
        gone = set(deleted)
        write_json(manifest_path, [m for m in manifest if m not in gone])
        bump_version()
        if base == VIDEO_BASE:
            for fid in deleted:
                _update_playlist_refs(fid, None)
    return deleted, failed


def api_delete_many(handler, section: str):
    body, err = _read_json_body(handler)
    if err:
        return err
    ids = body.get("ids") if isinstance(body, dict) else None
    if not isinstance(ids, list) or not ids:
        return {"error": "Expected {\"ids\": [..]}"}, 400
    base = VIDEO_BASE if section == "videos" else PLAYLIST_BASE
    deleted, failed = _delete_entries(base, ids)
    return {"deleted": deleted, "failed": failed}, 200


def _is_bx_problem(errors) -> bool:
    return any(
        e.startswith("bx file missing") or e == "no bxFiles set in meta.json"
        for e in errors
    )


def api_prune_videos(handler):
    """
    Remove videos with major problems from the manifest.
      folderMissing (default true): manifest entry whose folder is gone
      videoMissing  (default false): folder exists but contains no video at
                                     all (mp4/m4v/webm/mkv/mov) -> folder is
                                     DELETED too
      bxMissing     (default false): folder exists but its .bx file(s) are
                                     missing / unset -> folder is DELETED too
    dryRun=true only reports what would be removed.
    """
    body, err = _read_json_body(handler)
    if err:
        return err
    body = body if isinstance(body, dict) else {}
    folder_missing = bool(body.get("folderMissing", True))
    video_missing = bool(body.get("videoMissing", False))
    bx_missing = bool(body.get("bxMissing", False))
    dry = bool(body.get("dryRun", False))

    data, status = api_videos()
    if status != 200:
        return data, status

    targets = []  # {id, reason}
    for v in data:
        fid = v.get("_folder")
        errors = v.get("_errors", [])
        if not fid:
            continue
        if folder_missing and "video folder missing" in errors:
            targets.append({"id": fid, "reason": "video folder missing"})
        elif (
            video_missing
            and "video folder missing" not in errors
            and _video_file_missing(VIDEO_BASE / fid, v)
        ):
            targets.append({"id": fid, "reason": "video file not found"})
        elif bx_missing and _is_bx_problem(errors):
            targets.append({"id": fid, "reason": "missing .bx file(s)"})

    if dry:
        return {"targets": targets, "dryRun": True}, 200

    deleted, failed = _delete_entries(VIDEO_BASE, [t["id"] for t in targets])
    return {"pruned": deleted, "failed": failed, "targets": targets}, 200


# ── API: read meta ─────────────────────────────────────────────────────────────

def api_read_meta(section: str, folder_id: str):
    if not folder_id or "/" in folder_id or "\\" in folder_id or folder_id in (".", ".."):
        return {"error": "Invalid folder id"}, 400
    base = VIDEO_BASE if section == "videos" else PLAYLIST_BASE
    meta_path = base / folder_id / "meta.json"
    if not meta_path.exists():
        return {"error": f"meta.json not found for {folder_id}"}, 404
    try:
        data = read_json(meta_path)
        return data, 200
    except Exception as e:
        return {"error": str(e)}, 500


# ── API: write meta ────────────────────────────────────────────────────────────

def api_write_meta(handler, section: str, folder_id: str):
    if not folder_id or "/" in folder_id or "\\" in folder_id or folder_id in (".", ".."):
        return {"error": "Invalid folder id"}, 400
    base = VIDEO_BASE if section == "videos" else PLAYLIST_BASE
    folder_path = base / folder_id
    meta_path = folder_path / "meta.json"
    if not folder_path.exists():
        return {"error": f'Folder not found for {folder_id}'}, 404

    content_length = int(handler.headers.get("Content-Length", 0))
    if content_length == 0:
        return {"error": "Empty request body"}, 400

    raw = _read_body(handler.rfile, content_length)
    try:
        data = json.loads(raw)
    except json.JSONDecodeError as e:
        return {"error": f"Invalid JSON: {e}"}, 400

    write_json(meta_path, data)
    bump_version()
    return {"saved": folder_id}, 200


# ── API: reorder manifest ──────────────────────────────────────────────────────

def api_reorder(handler, section: str):
    base = VIDEO_BASE if section == "videos" else PLAYLIST_BASE
    manifest_path = base / "manifest.json"
    if not manifest_path.exists():
        return {"error": f"{section}/manifest.json not found"}, 404

    content_length = int(handler.headers.get("Content-Length", 0))
    if content_length == 0:
        return {"error": "Empty request body"}, 400

    raw = _read_body(handler.rfile, content_length)
    try:
        new_order = json.loads(raw)
    except json.JSONDecodeError as e:
        return {"error": f"Invalid JSON: {e}"}, 400

    if not isinstance(new_order, list) or not all(isinstance(x, str) for x in new_order):
        return {"error": "Expected a JSON array of strings"}, 400

    # Verify every entry exists in the current manifest (no injections)
    current = read_json(manifest_path)
    current_set = set(current)
    if set(new_order) != current_set:
        return {"error": "Reordered list must contain the same entries as the current manifest"}, 400

    write_json(manifest_path, new_order)
    bump_version()
    return {"reordered": section, "count": len(new_order)}, 200


# ── Multipart form parser (streaming) ─────────────────────────────────────────

def parse_multipart_form(handler):
    """
    Streaming multipart/form-data parser.
    File parts are written directly to temp files — never held in RAM.
    Returns (fields, files, temp_paths) where:
      fields     = {name: str}
      files      = {name: (original_filename, tmp_path_str)}
      temp_paths = [str]  — caller must unlink when done (missing_ok=True is fine)
    Callers should shutil.move(tmp_path, dest) to place files, then the temp
    is already gone; the finally cleanup handles any leftovers on error.
    """
    ct = handler.headers.get('Content-Type', '')
    m = re.search(r'boundary=([^\s;]+)', ct)
    if not m:
        raise ValueError("No boundary in Content-Type")

    boundary = m.group(1).strip('"\'')
    boundary_bytes = ('--' + boundary).encode('latin-1')
    end_of_part = b'\r\n' + boundary_bytes   # delimiter between parts

    content_length = int(handler.headers.get('Content-Length', 0))
    rfile = handler.rfile

    fields = {}
    files = {}
    temp_paths = []

    CHUNK = 256 * 1024   # 256 KB read chunks — small enough to keep memory low
    buf = bytearray()
    total_read = 0

    def refill():
        nonlocal total_read
        remaining = content_length - total_read
        if remaining <= 0:
            return False
        data = rfile.read(min(CHUNK, remaining))
        if not data:
            return False
        buf.extend(data)
        total_read += len(data)
        return True

    # Bootstrap: read until we can locate (and skip) the opening boundary line
    while boundary_bytes not in buf:
        if not refill():
            raise ValueError("Opening boundary not found in request body")
    skip_to = bytes(buf).index(boundary_bytes) + len(boundary_bytes)
    del buf[:skip_to]
    # Skip the \r\n that follows the opening boundary
    if bytes(buf)[:2] == b'\r\n':
        del buf[:2]

    while True:
        # Ensure we have complete headers in the buffer
        while b'\r\n\r\n' not in bytes(buf):
            if not refill():
                break

        buf_view = bytes(buf)

        # Terminal boundary suffix '--' means we're done
        if buf_view.startswith(b'--'):
            break

        hdr_end = buf_view.find(b'\r\n\r\n')
        if hdr_end == -1:
            break

        header_str = buf_view[:hdr_end].decode('utf-8', errors='replace')
        del buf[:hdr_end + 4]

        name_m = re.search(r'name="([^"]*)"', header_str, re.IGNORECASE)
        fname_m = re.search(r'filename="([^"]*)"', header_str, re.IGNORECASE)
        if not name_m:
            continue

        part_name = name_m.group(1)
        is_file = fname_m is not None
        filename = fname_m.group(1) if fname_m else None

        if is_file:
            # Stream body directly to a temp file — never in RAM
            suffix = Path(filename).suffix if filename else ''
            fd, tmp_path = tempfile.mkstemp(suffix=suffix)
            temp_paths.append(tmp_path)
            with os.fdopen(fd, 'wb') as tmp_f:
                while True:
                    buf_view = bytes(buf)
                    idx = buf_view.find(end_of_part)
                    if idx != -1:
                        tmp_f.write(buf_view[:idx])
                        del buf[:idx + len(end_of_part)]
                        break
                    # Write everything except the last (hold-back) bytes so we
                    # never split the boundary marker across two iterations.
                    hold = len(end_of_part)
                    safe = len(buf) - hold
                    if safe > 0:
                        tmp_f.write(bytes(buf[:safe]))
                        del buf[:safe]
                    if not refill():
                        tmp_f.write(bytes(buf))
                        buf.clear()
                        break
            files[part_name] = (filename, tmp_path)
        else:
            # Small text field — accumulate in memory (fields are always tiny)
            field_data = bytearray()
            while True:
                buf_view = bytes(buf)
                idx = buf_view.find(end_of_part)
                if idx != -1:
                    field_data.extend(buf_view[:idx])
                    del buf[:idx + len(end_of_part)]
                    break
                hold = len(end_of_part)
                safe = len(buf) - hold
                if safe > 0:
                    field_data.extend(buf[:safe])
                    del buf[:safe]
                if not refill():
                    field_data.extend(buf)
                    buf.clear()
                    break
            fields[part_name] = field_data.decode('utf-8', errors='replace')

        # After the boundary: '--' = final, '\r\n' = more parts follow
        buf_view = bytes(buf)
        if buf_view.startswith(b'--'):
            break
        if buf_view.startswith(b'\r\n'):
            del buf[:2]

    return fields, files, temp_paths


def _cleanup_temps(temp_paths):
    """Silently remove any leftover temp files (already-moved files are skipped)."""
    for p in temp_paths:
        try:
            Path(p).unlink(missing_ok=True)
        except OSError:
            pass


# ── API: create video package ──────────────────────────────────────────────────

def api_create_video(handler):
    ct = handler.headers.get('Content-Type', '')
    if 'multipart/form-data' not in ct:
        return {"error": "Expected multipart/form-data"}, 400

    temp_paths = []
    try:
        fields, files, temp_paths = parse_multipart_form(handler)
    except Exception as e:
        return {"error": f"Failed to parse form data: {e}"}, 400

    try:
        # ── Validate folder ID ──────────────────────────────────────────────────
        folder_id = fields.get('folderId', '').strip()
        if not folder_id:
            return {"error": "folderId is required"}, 400
        if '/' in folder_id or '\\' in folder_id or folder_id in ('.', '..'):
            return {"error": "Invalid folder ID"}, 400

        folder_path = VIDEO_BASE / folder_id
        if folder_path.exists():
            return {"error": f'Folder "{folder_id}" already exists'}, 409

        # ── Validate video file ─────────────────────────────────────────────────
        if 'video' not in files:
            return {"error": "Video file is required"}, 400
        video_filename, video_tmp = files['video']
        if not video_filename:
            return {"error": "Video file has no name"}, 400

        # ── Parse meta ──────────────────────────────────────────────────────────
        try:
            meta = json.loads(fields.get('meta', '{}'))
        except json.JSONDecodeError as e:
            return {"error": f"Invalid meta JSON: {e}"}, 400

        # ── Build the package ───────────────────────────────────────────────────
        folder_path.mkdir(parents=True, exist_ok=False)
        try:
            # Video — move temp file straight into place (no extra copy)
            shutil.move(video_tmp, str(folder_path / video_filename))
            meta['videoFile'] = video_filename

            # Thumbnail (optional)
            if 'thumbnail' in files:
                thumb_filename, thumb_tmp = files['thumbnail']
                if thumb_filename and thumb_tmp:
                    shutil.move(thumb_tmp, str(folder_path / thumb_filename))
                    meta['thumbnail'] = thumb_filename

            # BX files — sent as bx_0, bx_1, …
            bx_files_meta = []
            idx = 0
            while f'bx_{idx}' in files:
                bx_filename, bx_tmp = files[f'bx_{idx}']
                label = fields.get(f'bxLabel_{idx}', 'Default')
                if bx_filename and bx_tmp:
                    shutil.move(bx_tmp, str(folder_path / bx_filename))
                    bx_files_meta.append({"label": label, "file": bx_filename})
                idx += 1
            if bx_files_meta:
                meta['bxFiles'] = bx_files_meta

            # Font files — sent as font_0, font_1, …
            fidx = 0
            while f'font_{fidx}' in files:
                font_filename, font_tmp = files[f'font_{fidx}']
                if font_filename and font_tmp:
                    shutil.move(font_tmp, str(folder_path / font_filename))
                fidx += 1

            # Write meta.json
            write_json(folder_path / 'meta.json', meta)

            # Update manifest (prepend so it shows first)
            manifest_path = VIDEO_BASE / 'manifest.json'
            if manifest_path.exists():
                manifest = read_json(manifest_path)
            else:
                VIDEO_BASE.mkdir(parents=True, exist_ok=True)
                manifest = []
            manifest.insert(0, folder_id)
            write_json(manifest_path, manifest)

            bump_version()
            return {"created": folder_id}, 200

        except Exception as e:
            if folder_path.exists():
                shutil.rmtree(folder_path)
            return {"error": f"Failed to create package: {e}"}, 500
    finally:
        _cleanup_temps(temp_paths)


# ── API: update video package ──────────────────────────────────────────────────

def api_update_video(handler, folder_id: str):
    if not folder_id or '/' in folder_id or '\\' in folder_id or folder_id in ('.', '..'):
        return {"error": "Invalid folder id"}, 400

    ct = handler.headers.get('Content-Type', '')
    if 'multipart/form-data' not in ct:
        return {"error": "Expected multipart/form-data"}, 400

    folder_path = VIDEO_BASE / folder_id
    if not folder_path.exists():
        return {"error": f'Folder not found: {folder_id}'}, 404

    temp_paths = []
    try:
        fields, files, temp_paths = parse_multipart_form(handler)
    except Exception as e:
        return {"error": f"Failed to parse form data: {e}"}, 400

    try:
        # ── Parse meta ──────────────────────────────────────────────────────────
        try:
            meta = json.loads(fields.get('meta', '{}'))
        except json.JSONDecodeError as e:
            return {"error": f"Invalid meta JSON: {e}"}, 400

        # ── Handle folder rename ────────────────────────────────────────────────
        new_folder_id = fields.get('newFolderId', folder_id).strip()
        if not new_folder_id:
            new_folder_id = folder_id
        if '/' in new_folder_id or '\\' in new_folder_id or new_folder_id in ('.', '..'):
            return {"error": "Invalid new folder ID"}, 400

        if new_folder_id != folder_id:
            new_folder_path = VIDEO_BASE / new_folder_id
            if new_folder_path.exists():
                return {"error": f'Folder "{new_folder_id}" already exists'}, 409
            folder_path.rename(new_folder_path)
            folder_path = new_folder_path
            manifest_path = VIDEO_BASE / 'manifest.json'
            if manifest_path.exists():
                manifest = read_json(manifest_path)
                if folder_id in manifest:
                    idx = manifest.index(folder_id)
                    manifest[idx] = new_folder_id
                    write_json(manifest_path, manifest)
            _update_playlist_refs(folder_id, new_folder_id)

        # What was on disk BEFORE this save. The client's meta only carries
        # videoFile/thumbnail when they are NOT being replaced, so the old
        # names must come from the stored meta.json to clean up properly.
        try:
            old_meta = read_json(folder_path / 'meta.json')
        except Exception:
            old_meta = {}

        try:
            # ── Video file (optional replacement) ──────────────────────────────
            if 'video' in files:
                video_filename, video_tmp = files['video']
                if video_filename and video_tmp:
                    old_video = old_meta.get('videoFile')
                    if old_video and old_video != video_filename:
                        old_path = folder_path / old_video
                        if old_path.exists():
                            old_path.unlink()
                    shutil.move(video_tmp, str(folder_path / video_filename))
                    meta['videoFile'] = video_filename

            # ── Thumbnail (optional replacement) ───────────────────────────────
            if 'thumbnail' in files:
                thumb_filename, thumb_tmp = files['thumbnail']
                if thumb_filename and thumb_tmp:
                    old_thumb = old_meta.get('thumbnail')
                    if old_thumb and old_thumb != thumb_filename:
                        old_path = folder_path / old_thumb
                        if old_path.exists():
                            old_path.unlink()
                    shutil.move(thumb_tmp, str(folder_path / thumb_filename))
                    meta['thumbnail'] = thumb_filename

            # ── BX files ────────────────────────────────────────────────────────
            bx_count_str = fields.get('bxCount', '')
            if bx_count_str.isdigit():
                bx_count = int(bx_count_str)
                bx_files_meta = []
                for i in range(bx_count):
                    label = fields.get(f'bxLabel_{i}', 'Default')
                    if f'bxFile_{i}' in files:
                        bx_filename, bx_tmp = files[f'bxFile_{i}']
                        if bx_filename and bx_tmp:
                            shutil.move(bx_tmp, str(folder_path / bx_filename))
                            bx_files_meta.append({"label": label, "file": bx_filename})
                    elif f'bxExistingFile_{i}' in fields:
                        existing_name = fields[f'bxExistingFile_{i}']
                        if existing_name:
                            bx_files_meta.append({"label": label, "file": existing_name})
                if bx_files_meta:
                    meta['bxFiles'] = bx_files_meta
                    # Remove .bx files this save dropped from the video
                    kept = {b['file'] for b in bx_files_meta}
                    old_bx = [b.get('file') for b in (old_meta.get('bxFiles') or []) if isinstance(b, dict)]
                    if old_meta.get('bxFile'):
                        old_bx.append(old_meta['bxFile'])
                    for name in old_bx:
                        if name and name not in kept:
                            stale = folder_path / name
                            if stale.is_file() and stale.suffix.lower() == '.bx':
                                stale.unlink()

            # Font files — new uploads only; existing font files left in place
            fidx = 0
            while f'font_{fidx}' in files:
                font_filename, font_tmp = files[f'font_{fidx}']
                if font_filename and font_tmp:
                    shutil.move(font_tmp, str(folder_path / font_filename))
                fidx += 1

            # Write meta.json
            write_json(folder_path / 'meta.json', meta)
            bump_version()
            return {"updated": new_folder_id, "renamed": new_folder_id != folder_id}, 200

        except Exception as e:
            return {"error": f"Failed to update package: {e}"}, 500
    finally:
        _cleanup_temps(temp_paths)


# ── Video durations (cache + container parsers) ───────────────────────────────
#
# The browse page / playlist cards need every video's length WITHOUT loading the
# video. Many videos have no durationSecs in meta.json (imported packages, folders
# without meta.json, ...), so the manager keeps videos/durations.json up to date:
#   { "<folder id>": {"file": "...", "size": N, "mtime": N, "secs": 123.4} }
# Durations come from meta.json when present, otherwise they are read straight out
# of the file header (MP4/MOV `mvhd`, WebM/MKV Segment Info) or via ffprobe.

VIDEO_EXTS = (".mp4", ".m4v", ".webm", ".mkv", ".mov")
DURATIONS_PATH = VIDEO_BASE / "durations.json"
_dur_lock = threading.Lock()
_dur_timer = None


def _box_header(f, pos, end):
    """Return (type, header_size, box_size) of the MP4 box at pos, or None."""
    f.seek(pos)
    hdr = f.read(8)
    if len(hdr) < 8:
        return None
    size, typ = struct.unpack(">I4s", hdr)
    hsz = 8
    if size == 1:
        ext = f.read(8)
        if len(ext) < 8:
            return None
        size = struct.unpack(">Q", ext)[0]
        hsz = 16
    elif size == 0:
        size = end - pos
    if size < hsz:
        return None
    return typ, hsz, size


def _mp4_duration(path):
    """Duration in seconds from the moov/mvhd box (works for any file size)."""
    total = os.path.getsize(path)
    with open(path, "rb") as f:
        pos = 0
        while pos + 8 <= total:
            box = _box_header(f, pos, total)
            if not box:
                return None
            typ, hsz, size = box
            if typ == b"moov":
                inner, end = pos + hsz, pos + size
                while inner + 8 <= end:
                    child = _box_header(f, inner, end)
                    if not child:
                        return None
                    ctyp, chsz, csize = child
                    if ctyp == b"mvhd":
                        f.seek(inner + chsz)
                        version = f.read(1)[0]
                        f.read(3)
                        if version == 1:
                            f.read(16)
                            timescale, dur = struct.unpack(">IQ", f.read(12))
                        else:
                            f.read(8)
                            timescale, dur = struct.unpack(">II", f.read(8))
                        return dur / timescale if timescale and dur else None
                    inner += csize
                return None
            pos += size
    return None


def _read_vint(f, keep_marker):
    b = f.read(1)
    if not b:
        return None, 0
    first = b[0]
    length, mask = 1, 0x80
    while length <= 8 and not (first & mask):
        mask >>= 1
        length += 1
    if length > 8:
        return None, 0
    val = first if keep_marker else first & (mask - 1)
    rest = f.read(length - 1)
    if len(rest) < length - 1:
        return None, 0
    for byte in rest:
        val = (val << 8) | byte
    return val, length


def _mkv_duration(path):
    """Duration in seconds from a WebM/Matroska Segment Info element."""
    total = os.path.getsize(path)
    with open(path, "rb") as f:
        eid, _ = _read_vint(f, True)
        if eid != 0x1A45DFA3:  # EBML header
            return None
        size, _ = _read_vint(f, False)
        if size is None:
            return None
        f.seek(size, 1)
        eid, _ = _read_vint(f, True)
        if eid != 0x18538067:  # Segment
            return None
        ssize, slen = _read_vint(f, False)
        if ssize is None:
            return None
        seg_start = f.tell()
        seg_end = total if ssize == (1 << (7 * slen)) - 1 else min(total, seg_start + ssize)
        pos = seg_start
        while pos < seg_end:
            f.seek(pos)
            eid, _ = _read_vint(f, True)
            esz, elen = _read_vint(f, False)
            if eid is None or esz is None:
                return None
            data = f.tell()
            if eid == 0x1549A966:  # Info
                timescale, duration = 1000000, None
                p, end = data, data + esz
                while p < end:
                    f.seek(p)
                    cid, _ = _read_vint(f, True)
                    csz, _ = _read_vint(f, False)
                    if cid is None or csz is None:
                        return None
                    d = f.tell()
                    if cid == 0x2AD7B1:
                        timescale = int.from_bytes(f.read(csz), "big")
                    elif cid == 0x4489 and csz in (4, 8):
                        duration = struct.unpack(">f" if csz == 4 else ">d", f.read(csz))[0]
                    p = d + csz
                return duration * timescale / 1e9 if duration else None
            if eid == 0x1F43B675:  # Cluster reached without Info
                return None
            if esz == (1 << (7 * elen)) - 1:  # unknown size
                return None
            pos = data + esz
    return None


def _ffprobe_duration(path):
    if shutil.which("ffprobe") is None:
        return None
    import subprocess
    try:
        r = subprocess.run(
            ["ffprobe", "-v", "quiet", "-print_format", "json", "-show_format", str(path)],
            capture_output=True, text=True, timeout=15,
        )
        d = float(json.loads(r.stdout).get("format", {}).get("duration", 0))
        return d if d > 0 else None
    except Exception:
        return None


def _probe_duration(path):
    """Best-effort duration of a video file in seconds (None if unknown)."""
    ext = Path(path).suffix.lower()
    secs = None
    try:
        if ext in (".mp4", ".m4v", ".mov"):
            secs = _mp4_duration(path)
        elif ext in (".webm", ".mkv"):
            secs = _mkv_duration(path)
    except Exception:
        secs = None
    if not secs:
        secs = _ffprobe_duration(path)
    return round(secs, 3) if secs and secs > 0 else None


def _find_video_file(folder: Path, meta: dict, folder_id: str):
    """The file the player would use, else any video in the folder, else None."""
    declared = (meta or {}).get("videoFile")
    if declared and (folder / declared).is_file():
        return folder / declared
    for ext in VIDEO_EXTS:
        if (folder / (folder_id + ext)).is_file():
            return folder / (folder_id + ext)
    try:
        for f in sorted(folder.iterdir()):
            if f.is_file() and f.suffix.lower() in VIDEO_EXTS:
                return f
    except OSError:
        pass
    return None


def _video_file_missing(folder: Path, meta: dict) -> bool:
    """True if the folder holds no usable video file in any accepted format."""
    declared = (meta or {}).get("videoFile")
    if declared and (folder / declared).is_file():
        return False
    try:
        return not any(
            f.is_file() and f.suffix.lower() in VIDEO_EXTS for f in folder.iterdir()
        )
    except OSError:
        return True


def refresh_durations():
    """Rebuild videos/durations.json (reuses entries whose file did not change)."""
    with _dur_lock:
        try:
            cache = read_json(DURATIONS_PATH) if DURATIONS_PATH.exists() else {}
        except Exception:
            cache = {}
        manifest_path = VIDEO_BASE / "manifest.json"
        try:
            manifest = read_json(manifest_path) if manifest_path.exists() else []
        except Exception:
            manifest = []
        fresh = {}
        for fid in manifest:
            if not isinstance(fid, str):
                continue
            folder = VIDEO_BASE / fid
            try:
                meta = read_json(folder / "meta.json")
            except Exception:
                meta = {}
            vf = _find_video_file(folder, meta, fid)
            if not vf:
                continue
            try:
                st = vf.stat()
            except OSError:
                continue
            sig = {"file": vf.name, "size": st.st_size, "mtime": int(st.st_mtime)}
            old = cache.get(fid)
            if old and all(old.get(k) == v for k, v in sig.items()) and old.get("secs"):
                fresh[fid] = old
                continue
            secs = None
            if meta.get("durationSecs"):
                secs = float(meta["durationSecs"])
            elif meta.get("duration"):
                secs = float(meta["duration"]) / 60.0
            if not secs:
                secs = _probe_duration(vf)
            if secs:
                fresh[fid] = {**sig, "secs": round(secs, 3)}
        if fresh != cache:
            VIDEO_BASE.mkdir(parents=True, exist_ok=True)
            tmp = DURATIONS_PATH.with_suffix(".json.tmp")
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(fresh, f, ensure_ascii=False)
            os.replace(tmp, DURATIONS_PATH)
            # Tell open pages (they poll the version) to re-read the durations,
            # without going through bump_version(), which would re-trigger us.
            global _version
            _version += 1
        return fresh


def _refresh_durations_soon(delay=0.6):
    """Debounced background refresh, triggered by every library write."""
    global _dur_timer
    if _dur_timer is not None:
        _dur_timer.cancel()
    _dur_timer = threading.Timer(delay, lambda: _safe(refresh_durations))
    _dur_timer.daemon = True
    _dur_timer.start()


def _safe(fn):
    try:
        fn()
    except Exception as e:  # never let a background job kill the manager
        print(f"[manager] background task failed: {e}", flush=True)


def _backfill_playlist_totals():
    """Fix playlists whose stored total runtime is missing or 0."""
    manifest_path = PLAYLIST_BASE / "manifest.json"
    if not manifest_path.exists():
        return
    for pl_id in read_json(manifest_path):
        meta_path = PLAYLIST_BASE / pl_id / "meta.json"
        try:
            meta = read_json(meta_path)
        except Exception:
            continue
        if meta.get("totalDurationSecs"):
            continue
        total = round(_tally_playlist_duration(meta.get("videos", [])), 3)
        if total > 0:
            meta["totalDurationSecs"] = total
            write_json(meta_path, meta)


def _startup_backfill():
    _safe(refresh_durations)
    _safe(_backfill_playlist_totals)


# ── Playlist duration tally ────────────────────────────────────────────────────

def _tally_playlist_duration(videos: list):
    """
    Sum duration across all video entries in a playlist.
    Priority per video:
      1. durationSecs  (float, seconds)
      2. duration      (int, frames @ 60 fps)
      3. probe the actual video file via a subprocess ffprobe if available
    Always returns a float (0.0 if truly nothing can be determined).
    """
    import shutil
    import subprocess

    total = 0.0
    has_ffprobe = shutil.which('ffprobe') is not None

    for entry in videos:
        folder_id = entry if isinstance(entry, str) else (entry.get('id') or entry.get('videoId') or '')
        if not folder_id:
            continue

        folder = VIDEO_BASE / folder_id
        meta_path = folder / 'meta.json'

        video_dur = None

        # ── 1. Read from meta.json ──────────────────────────────────────────
        try:
            vmeta = read_json(meta_path)
            if vmeta.get('durationSecs') is not None:
                video_dur = float(vmeta['durationSecs'])
            elif vmeta.get('duration') is not None:
                video_dur = float(vmeta['duration']) / 60.0  # frames → secs @ 60fps
        except Exception:
            vmeta = {}

        # ── 1b. Read the duration straight from the video file header ───────
        if video_dur is None:
            vf = _find_video_file(folder, vmeta if vmeta else {}, folder_id)
            if vf:
                video_dur = _probe_duration(vf)

        # ── 2. Probe the video file if still unknown ────────────────────────
        if video_dur is None and has_ffprobe:
            video_file = vmeta.get('videoFile') if vmeta else None
            if not video_file:
                # Guess: look for any video file in the folder
                for ext in ('.mp4', '.webm', '.mkv', '.mov'):
                    candidate = folder / (folder_id + ext)
                    if candidate.exists():
                        video_file = candidate.name
                        break
                if not video_file and folder.is_dir():
                    for f in sorted(folder.iterdir()):
                        if f.suffix.lower() in ('.mp4', '.webm', '.mkv', '.mov'):
                            video_file = f.name
                            break
            if video_file:
                video_path = folder / video_file
                if video_path.exists():
                    try:
                        result = subprocess.run(
                            ['ffprobe', '-v', 'quiet', '-print_format', 'json',
                             '-show_format', str(video_path)],
                            capture_output=True, text=True, timeout=10
                        )
                        import json as _json
                        probe = _json.loads(result.stdout)
                        dur = float(probe.get('format', {}).get('duration', 0))
                        if dur > 0:
                            video_dur = dur
                            # Persist so future saves don't need to probe again
                            try:
                                vmeta['durationSecs'] = round(dur, 3)
                                write_json(meta_path, vmeta)
                            except Exception:
                                pass
                    except Exception:
                        pass

        if video_dur is not None:
            total += video_dur
        else:
            print(f'[tally] Warning: no duration found for video "{folder_id}"', flush=True)

    return total


# ── API: create playlist ───────────────────────────────────────────────────────

def api_create_playlist(handler):
    ct = handler.headers.get('Content-Type', '')
    if 'multipart/form-data' not in ct:
        return {"error": "Expected multipart/form-data"}, 400

    temp_paths = []
    try:
        fields, files, temp_paths = parse_multipart_form(handler)
    except Exception as e:
        return {"error": f"Failed to parse form data: {e}"}, 400

    try:
        folder_id = fields.get('folderId', '').strip()
        if not folder_id:
            return {"error": "folderId is required"}, 400
        if '/' in folder_id or '\\' in folder_id or folder_id in ('.', '..'):
            return {"error": "Invalid folder ID"}, 400

        folder_path = PLAYLIST_BASE / folder_id
        if folder_path.exists():
            return {"error": f'Folder "{folder_id}" already exists'}, 409

        try:
            meta = json.loads(fields.get('meta', '{}'))
        except json.JSONDecodeError as e:
            return {"error": f"Invalid meta JSON: {e}"}, 400

        folder_path.mkdir(parents=True, exist_ok=False)
        try:
            if 'thumbnail' in files:
                thumb_filename, thumb_tmp = files['thumbnail']
                if thumb_filename and thumb_tmp:
                    shutil.move(thumb_tmp, str(folder_path / thumb_filename))
                    meta['thumbnail'] = thumb_filename

            total_dur = _tally_playlist_duration(meta.get('videos', []))
            meta['totalDurationSecs'] = round(total_dur, 3)

            write_json(folder_path / 'meta.json', meta)

            manifest_path = PLAYLIST_BASE / 'manifest.json'
            if manifest_path.exists():
                manifest = read_json(manifest_path)
            else:
                PLAYLIST_BASE.mkdir(parents=True, exist_ok=True)
                manifest = []
            manifest.insert(0, folder_id)
            write_json(manifest_path, manifest)
            bump_version()
            return {"created": folder_id}, 200

        except Exception as e:
            if folder_path.exists():
                shutil.rmtree(folder_path)
            return {"error": f"Failed to create playlist: {e}"}, 500
    finally:
        _cleanup_temps(temp_paths)


# ── API: update playlist ───────────────────────────────────────────────────────

def api_update_playlist(handler, folder_id: str):
    if not folder_id or '/' in folder_id or '\\' in folder_id or folder_id in ('.', '..'):
        return {"error": "Invalid folder id"}, 400

    ct = handler.headers.get('Content-Type', '')
    if 'multipart/form-data' not in ct:
        return {"error": "Expected multipart/form-data"}, 400

    folder_path = PLAYLIST_BASE / folder_id
    if not folder_path.exists():
        return {"error": f'Folder not found: {folder_id}'}, 404

    temp_paths = []
    try:
        fields, files, temp_paths = parse_multipart_form(handler)
    except Exception as e:
        return {"error": f"Failed to parse form data: {e}"}, 400

    try:
        try:
            meta = json.loads(fields.get('meta', '{}'))
        except json.JSONDecodeError as e:
            return {"error": f"Invalid meta JSON: {e}"}, 400

        new_folder_id = fields.get('newFolderId', folder_id).strip() or folder_id
        if '/' in new_folder_id or '\\' in new_folder_id or new_folder_id in ('.', '..'):
            return {"error": "Invalid new folder ID"}, 400

        if new_folder_id != folder_id:
            new_folder_path = PLAYLIST_BASE / new_folder_id
            if new_folder_path.exists():
                return {"error": f'Folder "{new_folder_id}" already exists'}, 409
            folder_path.rename(new_folder_path)
            folder_path = new_folder_path
            manifest_path = PLAYLIST_BASE / 'manifest.json'
            if manifest_path.exists():
                manifest = read_json(manifest_path)
                if folder_id in manifest:
                    manifest[manifest.index(folder_id)] = new_folder_id
                    write_json(manifest_path, manifest)

        try:
            old_pl_meta = read_json(folder_path / 'meta.json')
        except Exception:
            old_pl_meta = {}

        try:
            if 'thumbnail' in files:
                thumb_filename, thumb_tmp = files['thumbnail']
                if thumb_filename and thumb_tmp:
                    old_thumb = old_pl_meta.get('thumbnail')
                    if old_thumb and old_thumb != thumb_filename:
                        old_path = folder_path / old_thumb
                        if old_path.exists():
                            old_path.unlink()
                    shutil.move(thumb_tmp, str(folder_path / thumb_filename))
                    meta['thumbnail'] = thumb_filename

            total_dur = _tally_playlist_duration(meta.get('videos', []))
            meta['totalDurationSecs'] = round(total_dur, 3)

            write_json(folder_path / 'meta.json', meta)
            bump_version()
            return {"updated": new_folder_id, "renamed": new_folder_id != folder_id}, 200

        except Exception as e:
            return {"error": f"Failed to update playlist: {e}"}, 500
    finally:
        _cleanup_temps(temp_paths)


# ── API: export package (zip) ──────────────────────────────────────────────────

def api_export_package(handler):
    content_length = int(handler.headers.get('Content-Length', 0))
    if content_length == 0:
        return {"error": "Empty request body"}, 400

    raw = _read_body(handler.rfile, content_length)
    try:
        body = json.loads(raw)
    except json.JSONDecodeError as e:
        return {"error": f"Invalid JSON: {e}"}, 400

    video_ids = [v for v in body.get('videos', []) if isinstance(v, str)]
    playlist_ids = [p for p in body.get('playlists', []) if isinstance(p, str)]

    if not video_ids and not playlist_ids:
        return {"error": "No videos or playlists selected"}, 400

    for vid in video_ids:
        if '/' in vid or '\\' in vid or vid in ('.', '..'):
            return {"error": f"Invalid video id: {vid}"}, 400
    for pid in playlist_ids:
        if '/' in pid or '\\' in pid or pid in ('.', '..'):
            return {"error": f"Invalid playlist id: {pid}"}, 400

    filename = body.get('filename', 'package').strip() or 'package'
    filename = re.sub(r'[^\w\-. ]', '_', filename).strip()
    if not filename.endswith('.zip'):
        filename += '.zip'

    # Write to a temp file instead of an in-memory BytesIO so we never hold
    # the entire (potentially multi-GB) zip in RAM at once.
    tmp = tempfile.NamedTemporaryFile(delete=False, suffix='.zip')
    tmp_path = tmp.name
    try:
        with zipfile.ZipFile(tmp, 'w', zipfile.ZIP_DEFLATED, allowZip64=True) as zf:
            for vid in video_ids:
                folder = VIDEO_BASE / vid
                if not folder.is_dir():
                    continue
                for file_path in sorted(folder.rglob('*')):
                    if file_path.is_file():
                        arc_name = f"videos/{vid}/{file_path.relative_to(folder)}"
                        zf.write(file_path, arc_name)

            for pid in playlist_ids:
                folder = PLAYLIST_BASE / pid
                if not folder.is_dir():
                    continue
                for file_path in sorted(folder.rglob('*')):
                    if file_path.is_file():
                        arc_name = f"playlists/{pid}/{file_path.relative_to(folder)}"
                        zf.write(file_path, arc_name)

        zip_size = Path(tmp_path).stat().st_size

        handler.send_response(200)
        handler.send_header('Content-Type', 'application/zip')
        handler.send_header('Content-Disposition', f'attachment; filename="{filename}"')
        handler.send_header('Content-Length', str(zip_size))
        handler.send_header('Access-Control-Allow-Origin', '*')
        handler.send_header('Cache-Control', 'no-store')
        handler.end_headers()

        # Stream the zip to the client in 4 MB chunks — never holds full zip in RAM
        CHUNK = 4 * 1024 * 1024
        with open(tmp_path, 'rb') as f:
            while True:
                chunk = f.read(CHUNK)
                if not chunk:
                    break
                try:
                    handler.wfile.write(chunk)
                except (BrokenPipeError, ConnectionResetError):
                    break  # client disconnected mid-download

    finally:
        try:
            Path(tmp_path).unlink(missing_ok=True)
        except OSError:
            pass

    return None, None   # already sent



# ── Export token store (in-memory, one-use) ────────────────────────────────────
import secrets
import time

_export_tokens = {}   # token -> {videos, playlists, filename, created}
_EXPORT_TOKEN_TTL = 300  # seconds


def _purge_export_tokens():
    cutoff = time.time() - _EXPORT_TOKEN_TTL
    for t in [t for t, j in _export_tokens.items() if j.get("created", 0) < cutoff]:
        _export_tokens.pop(t, None)

def api_export_token(handler):
    """POST: store export job, return a one-use token."""
    content_length = int(handler.headers.get('Content-Length', 0))
    if content_length == 0:
        return {"error": "Empty request body"}, 400
    try:
        body = json.loads(_read_body(handler.rfile, content_length))
    except json.JSONDecodeError as e:
        return {"error": f"Invalid JSON: {e}"}, 400

    video_ids    = [v for v in body.get('videos', [])    if isinstance(v, str)]
    playlist_ids = [p for p in body.get('playlists', []) if isinstance(p, str)]
    if not video_ids and not playlist_ids:
        return {"error": "No videos or playlists selected"}, 400

    for vid in video_ids:
        if '/' in vid or '\\' in vid or vid in ('.', '..'):
            return {"error": f"Invalid video id: {vid}"}, 400
    for pid in playlist_ids:
        if '/' in pid or '\\' in pid or pid in ('.', '..'):
            return {"error": f"Invalid playlist id: {pid}"}, 400

    _purge_export_tokens()
    token = secrets.token_urlsafe(32)
    _export_tokens[token] = {
        "videos":    video_ids,
        "playlists": playlist_ids,
        "filename":  body.get("filename", "package"),
        "created":   time.time(),
    }
    return {"token": token}, 200


# ── Chunked transfer writer ────────────────────────────────────────────────────
# Wraps handler.wfile so zipfile can write directly to the HTTP response
# without buffering the entire archive in RAM or on disk first.
# Uses HTTP/1.1 chunked transfer encoding: each write is framed as
#   <hex-length>\r\n<data>\r\n
# terminated by a zero-length chunk.

class _ChunkedWriter:
    FLUSH_SIZE = 2 * 1024 * 1024  # flush to client every 2 MB

    def __init__(self, wfile):
        self._wfile = wfile
        self._buf   = bytearray()
        self._pos   = 0   # logical bytes written — zipfile uses this for offsets

    def write(self, data):
        self._buf.extend(data)
        self._pos += len(data)
        if len(self._buf) >= self.FLUSH_SIZE:
            self._flush()
        return len(data)

    def flush(self):
        self._flush()

    def _flush(self):
        if not self._buf:
            return
        chunk = bytes(self._buf)
        self._buf = bytearray()
        try:
            self._wfile.write(f"{len(chunk):x}\r\n".encode())
            self._wfile.write(chunk)
            self._wfile.write(b"\r\n")
            self._wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass

    def close(self):
        self._flush()
        try:
            self._wfile.write(b"0\r\n\r\n")
            self._wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass

    # Returning False makes zipfile use streaming data descriptors per entry,
    # but tell() must still return accurate offsets so the central directory is valid.
    def seekable(self): return False
    def tell(self):     return self._pos


# Already-compressed extensions — store them as-is, don't waste CPU deflating
_STORED_EXTS = {
    ".mp4", ".webm", ".mkv", ".mov", ".avi",
    ".jpg", ".jpeg", ".png", ".gif", ".webp",
    ".zip", ".gz", ".bz2", ".xz", ".zst",
}


def api_export_download(handler, token):
    """GET: consume token, stream zip directly to browser via chunked encoding."""
    _purge_export_tokens()
    job = _export_tokens.pop(token, None)
    if job is None:
        return {"error": "Invalid or expired token"}, 404

    video_ids    = job["videos"]
    playlist_ids = job["playlists"]
    filename     = re.sub(r'[^\w\-. ]', '_', job["filename"].strip()) or "package"
    if not filename.endswith(".zip"):
        filename += ".zip"

    # Send headers immediately — browser sees the download start right away
    handler.protocol_version = "HTTP/1.1"
    handler.send_response(200)
    handler.send_header("Content-Type", "application/zip")
    handler.send_header("Content-Disposition", f'attachment; filename="{filename}"')
    handler.send_header("Transfer-Encoding", "chunked")
    handler.send_header("Access-Control-Allow-Origin", "*")
    handler.send_header("Cache-Control", "no-store")
    handler.end_headers()

    writer = _ChunkedWriter(handler.wfile)
    try:
        with zipfile.ZipFile(writer, "w", allowZip64=True) as zf:
            def add_folder(base_path, arc_prefix):
                for file_path in sorted(base_path.rglob("*")):
                    if not file_path.is_file():
                        continue
                    compress = (
                        zipfile.ZIP_STORED
                        if file_path.suffix.lower() in _STORED_EXTS
                        else zipfile.ZIP_DEFLATED
                    )
                    arc_name = f"{arc_prefix}/{file_path.relative_to(base_path)}"
                    zf.write(file_path, arc_name, compress_type=compress)

            for vid in video_ids:
                folder = VIDEO_BASE / vid
                if folder.is_dir():
                    add_folder(folder, f"videos/{vid}")

            for pid in playlist_ids:
                folder = PLAYLIST_BASE / pid
                if folder.is_dir():
                    add_folder(folder, f"playlists/{pid}")
    except (BrokenPipeError, ConnectionResetError):
        pass   # client disconnected mid-download — not an error
    finally:
        writer.close()

    return None, None

# ── HTTP handler ───────────────────────────────────────────────────────────────

class ManagerHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(APP_DIR), **kwargs)

    def end_headers(self):
        # manager.html and friends must never come from the browser's cache,
        # or a new version would need a hard refresh. (JSON responses already
        # set their own Cache-Control; don't add a duplicate.)
        buffered = getattr(self, "_headers_buffer", [])
        if not any(h.lower().startswith(b"cache-control") for h in buffered):
            self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def do_GET(self):
        path = urlparse(self.path).path.rstrip("/")
        if path == "/manager-api/config":
            self._send_json({"httpPort": HTTP_PORT, "managerPort": PORT})
        elif path == "/config.json":
            # nav-config.js fetches /config.json from whatever port it's on
            try:
                with open(ROOT / "config.json", "rb") as f:
                    body = f.read()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(body)
            except OSError:
                self.send_error(404)
        elif path == "/manager-api/version":
            self._send_json({"version": _version})
        elif path == "/manager-api/export-download":
            from urllib.parse import parse_qs
            qs = parse_qs(urlparse(self.path).query)
            token = qs.get("token", [None])[0]
            if not token:
                self._send_json({"error": "Missing token"}, 400)
            else:
                try:
                    result, status = api_export_download(self, token)
                    if result is not None:
                        self._send_json(result, status)
                except Exception as e:
                    self._send_json({"error": str(e)}, 500)
        elif path == "/manager-api/videos":
            self._send_json(*api_videos())
        elif path == "/manager-api/playlists":
            self._send_json(*api_playlists())
        elif path.startswith("/manager-api/videos/") and path.endswith("/meta"):
            folder_id = unquote(path[len("/manager-api/videos/"):-len("/meta")])
            self._send_json(*api_read_meta("videos", folder_id))
        elif path.startswith("/manager-api/playlists/") and path.endswith("/meta"):
            folder_id = unquote(path[len("/manager-api/playlists/"):-len("/meta")])
            self._send_json(*api_read_meta("playlists", folder_id))
        else:
            super().do_GET()

    def do_POST(self):
        path = urlparse(self.path).path.rstrip("/")
        if path == "/manager-api/import":
            try:
                self._send_json(*api_import(self))
            except Exception as e:
                self._send_json({"error": str(e)}, 500)
        elif path == "/manager-api/videos/prune":
            try:
                self._send_json(*api_prune_videos(self))
            except Exception as e:
                self._send_json({"error": str(e)}, 500)
        elif path == "/manager-api/videos/delete-many":
            try:
                self._send_json(*api_delete_many(self, "videos"))
            except Exception as e:
                self._send_json({"error": str(e)}, 500)
        elif path == "/manager-api/playlists/delete-many":
            try:
                self._send_json(*api_delete_many(self, "playlists"))
            except Exception as e:
                self._send_json({"error": str(e)}, 500)
        elif path == "/manager-api/videos/create":
            try:
                self._send_json(*api_create_video(self))
            except Exception as e:
                self._send_json({"error": str(e)}, 500)
        elif re.match(r'^/manager-api/videos/[^/]+/update$', path):
            folder_id = unquote(path[len("/manager-api/videos/"):-len("/update")])
            try:
                self._send_json(*api_update_video(self, folder_id))
            except Exception as e:
                self._send_json({"error": str(e)}, 500)
        elif path == "/manager-api/videos/reorder":
            try:
                self._send_json(*api_reorder(self, "videos"))
            except Exception as e:
                self._send_json({"error": str(e)}, 500)
        elif path == "/manager-api/playlists/reorder":
            try:
                self._send_json(*api_reorder(self, "playlists"))
            except Exception as e:
                self._send_json({"error": str(e)}, 500)
        elif path == "/manager-api/playlists/create":
            try:
                self._send_json(*api_create_playlist(self))
            except Exception as e:
                self._send_json({"error": str(e)}, 500)
        elif re.match(r'^/manager-api/playlists/[^/]+/update$', path):
            pl_id = unquote(path[len("/manager-api/playlists/"):-len("/update")])
            try:
                self._send_json(*api_update_playlist(self, pl_id))
            except Exception as e:
                self._send_json({"error": str(e)}, 500)
        elif path == "/manager-api/export-token":
            try:
                result, status = api_export_token(self)
                self._send_json(result, status)
            except Exception as e:
                self._send_json({"error": str(e)}, 500)
        elif path.startswith("/manager-api/videos/") and path.endswith("/meta"):
            folder_id = unquote(path[len("/manager-api/videos/"):-len("/meta")])
            try:
                self._send_json(*api_write_meta(self, "videos", folder_id))
            except Exception as e:
                self._send_json({"error": str(e)}, 500)
        elif path.startswith("/manager-api/playlists/") and path.endswith("/meta"):
            folder_id = unquote(path[len("/manager-api/playlists/"):-len("/meta")])
            try:
                self._send_json(*api_write_meta(self, "playlists", folder_id))
            except Exception as e:
                self._send_json({"error": str(e)}, 500)
        else:
            self.send_error(404)

    def do_DELETE(self):
        path = urlparse(self.path).path.rstrip("/")
        try:
            if path.startswith("/manager-api/videos/"):
                folder_id = unquote(path[len("/manager-api/videos/"):])
                self._send_json(*api_delete_video(folder_id))
            elif path.startswith("/manager-api/playlists/"):
                folder_id = unquote(path[len("/manager-api/playlists/"):])
                self._send_json(*api_delete_playlist(folder_id))
            else:
                self.send_error(404)
        except Exception as e:
            self._send_json({"error": str(e)}, 500)

    def _send_json(self, data, status=200):
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        pass  # suppress per-request noise


# ── Entry point ────────────────────────────────────────────────────────────────

class _ThreadingHTTPServer(ThreadingMixIn, HTTPServer):
    """Handle each request in its own thread so large downloads don't block the manager."""
    daemon_threads = True

if __name__ == "__main__":

    ossm_relay.start(OSSM_PORT)
    threading.Thread(target=_startup_backfill, daemon=True).start()
    server = _ThreadingHTTPServer(("0.0.0.0", PORT), ManagerHandler)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")
        sys.exit(0)
