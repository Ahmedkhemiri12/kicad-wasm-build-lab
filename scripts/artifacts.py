#!/usr/bin/env python3
"""Validate the editor subset and preserve the actual emitted runtime sidecars."""
import datetime
import gzip
import hashlib
import json
import os
import pathlib
import shutil
import sys

source = pathlib.Path(sys.argv[1]).resolve()
evidence = pathlib.Path(sys.argv[2]).resolve()
output = source / "build-wasm/output"
destination = pathlib.Path(os.environ.get("GITHUB_WORKSPACE", source.parent)) / "artifacts/editor"
mandatory = ("kicad_editor.js", "kicad_editor.wasm", "wx.js", "wx-dom.js", "images.tar.gz")
evidence.mkdir(parents=True, exist_ok=True)
problems = []
for name in mandatory:
    path = output / name
    if not path.is_file() or path.is_symlink() or path.stat().st_size == 0:
        problems.append(f"missing or empty regular file: {name}")
if not problems:
    with (output / "kicad_editor.wasm").open("rb") as handle:
        if handle.read(8) != b"\x00asm\x01\x00\x00\x00":
            problems.append("editor has an invalid WASM v1 header")
    for name in ("kicad_editor.js", "wx.js", "wx-dom.js"):
        with (output / name).open("rb") as handle:
            start = handle.read(1024).lstrip().lower()
        if start.startswith((b"<!doctype html", b"<html")):
            problems.append(f"HTML response in runtime JS: {name}")
    try:
        with gzip.open(output / "images.tar.gz", "rb") as handle:
            while handle.read(1024 * 1024):
                pass
    except (OSError, EOFError) as exc:
        problems.append(f"invalid images archive: {exc}")
files = []
if not problems:
    destination.mkdir(parents=True, exist_ok=True)
    for path in sorted(output.iterdir()):
        if path.is_file() and not path.is_symlink():
            shutil.copyfile(path, destination / path.name)
            with path.open("rb") as handle:
                digest = hashlib.sha256()
                for chunk in iter(lambda: handle.read(1024 * 1024), b""):
                    digest.update(chunk)
            files.append({"name": path.name, "bytes": path.stat().st_size, "sha256": digest.hexdigest()})
record = {"schema_version": 1, "recorded_at_utc": datetime.datetime.now(datetime.timezone.utc).isoformat(),
          "profile": "editor-only-native-release-3d-off-wasm-opt-off-j2",
          "inventory_status": "PASS" if not problems else "FAIL", "e0_qualified": False,
          "effective_runtime_version": None, "browser_exercised": False,
          "upstream_commit": "ad61129194b6ab81250d13692797ca4657729373",
          "required_files": list(mandatory), "files": files, "problems": problems}
(evidence / "editor-artifacts.json").write_text(json.dumps(record, indent=2) + "\n")
if files:
    (destination / "SHA256SUMS").write_text("".join(f"{item['sha256']}  {item['name']}\n" for item in files))
print(json.dumps(record, indent=2))
raise SystemExit(0 if not problems else 1)
