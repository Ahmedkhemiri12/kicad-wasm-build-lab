#!/usr/bin/env python3
"""Bind and independently apply the generated JavaScript patch on the hosted runner."""
import difflib
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

original, hardened, out, upstream = map(Path, sys.argv[1:])
assert os.environ.get("GITHUB_ACTIONS") == "true"
assert os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted"
original = original / "kicad_editor.js"
hardened = hardened / "kicad_editor.js"
old, new = original.read_bytes(), hardened.read_bytes()
digest = lambda contents: hashlib.sha256(contents).hexdigest()
binding = json.loads((out / "csp-sidecar-binding.json").read_text())
assert digest(old) == binding["inputJavaScriptSha256"]
assert digest(new) == binding["actualJavaScriptSha256"]
assert hashlib.sha256((original.parent / "kicad_editor.wasm").read_bytes()).hexdigest() == binding["wasmSha256"]
assert (original.parent / "kicad_editor.wasm").read_bytes() == (hardened.parent / "kicad_editor.wasm").read_bytes()
clean = subprocess.check_output(["git", "-C", upstream, "status", "--porcelain", "--untracked-files=no"], text=True).strip()
assert clean == "", clean
patch = out / "corresponding-source/csp-emscripten-invokers.patch"
patch.write_bytes("".join(difflib.unified_diff(
    old.decode("utf-8").splitlines(keepends=True),
    new.decode("utf-8").splitlines(keepends=True),
    fromfile="a/kicad_editor.js",
    tofile="b/kicad_editor.js",
)).encode("utf-8"))
with tempfile.TemporaryDirectory() as work:
    recovery = Path(work) / original.name
    recovery.write_bytes(old)
    subprocess.run(["git", "apply", "--check", str(patch.resolve())], cwd=work, check=True)
    subprocess.run(["git", "apply", str(patch.resolve())], cwd=work, check=True)
    assert recovery.read_bytes() == new
revision = "fd7ad643336b56ac543153652fecb980acd427ec"
record = {
    "sidecarImplementationCommit": revision, "upstreamCommit": subprocess.check_output(
        ["git", "-C", upstream, "rev-parse", "HEAD"], text=True).strip(),
    "patch": patch.name, "patchSha256": digest(patch.read_bytes()),
    "inputJavaScriptSha256": digest(old), "outputJavaScriptSha256": digest(new),
    "wasmSha256": binding["wasmSha256"], "pcbjamCheckoutUnmodifiedByInvokers": True,
    "patchAppliedAndMatched": True,
}
(out / "csp-patch-audit.json").write_text(json.dumps(record, indent=2) + "\n")
print("E4S_CSP " + json.dumps(record))
