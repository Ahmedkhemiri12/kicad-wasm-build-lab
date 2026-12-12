"""Verify the exact prior build and bind it to its public source overlay."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess

source = Path(os.environ["SOURCE_DIR"])
evidence = Path(os.environ["E05_EVIDENCE"])
artifacts = Path(os.environ["EDITOR_DIR"])
build_evidence = Path("evidence")
patch = Path("patches/no-3d-viewer-config.patch")
# Cross-checked with GitHub build run 48944745243 and its public inventory.
patch_sha = "2392016091b4c34c3cd17f06edbdad28bee7436b24cf65d9c4fb82a5c2990df5"
wasm_sha = "3b1354e772763b17034a8efae838f8c5bae176385a1ea4d4ba470ca00bcca964"
commit = "ad61129194b6ab81250d13692797ca4657729373"
tree = "4e8b084c33af2204eb3065019175d87523647a3a"
builder = "38ae0b1766bf73d5dd29196b9f26616b12dd6bf5"


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as file:
        for chunk in iter(lambda: file.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def require(condition, message):
    if not condition:
        raise SystemExit(message)


require(os.environ["EXACT_CACHE_HIT"] == "true", "No exact cache hit; cannot qualify substitute bytes")
inventory = json.loads((build_evidence / "editor-artifacts.json").read_text())
provenance = json.loads((build_evidence / "provenance-after.json").read_text())
require(inventory["inventory_status"] == "PASS" and inventory["upstream_commit"] == commit,
        "Expected passing pinned editor inventory")
require(provenance["context"]["GITHUB_SHA"] == builder and
        provenance["context"]["GITHUB_RUN_ID"] == "48944745243" and
        provenance["context"]["GITHUB_RUN_ATTEMPT"] == "1", "Unexpected build provenance")
require(provenance["source"]["commit"]["stdout"] == commit and
        provenance["source"]["tree"]["stdout"] == tree, "Unexpected compiled source identity")
required = {"kicad_editor.js", "kicad_editor.wasm", "wx.js", "wx-dom.js", "images.tar.gz"}
seen = set()
for file in inventory["files"]:
    name = file["name"]
    require(name == Path(name).name and name not in (".", "..") and name not in seen,
            f"Invalid artifact name: {name}")
    path = artifacts / name
    require(path.is_file() and not path.is_symlink() and path.stat().st_size == file["bytes"] and
            sha256(path) == file["sha256"], f"Cached editor artifact differs: {name}")
    seen.add(name)
require(required <= seen and sha256(artifacts / "kicad_editor.wasm") == wasm_sha,
        "Cached editor files or WASM identity differ")
require(sha256(patch) == patch_sha and
        (build_evidence / "source-patch.sha256").read_text().split()[0] == patch_sha,
        "Public overlay differs from the patch recorded by the build")
subprocess.run(["git", "-C", str(source), "apply", "--check", "--index", str(patch.resolve())],
               check=True)
out = evidence / "corresponding-source"
out.mkdir(parents=True, exist_ok=True)
shutil.copyfile(patch, out / patch.name)
shutil.copyfile(build_evidence / "source-patch.diff", out / "compiled-source.diff")
shutil.copyfile(build_evidence / "editor-artifacts.json", out / "editor-artifacts.json")
(out / "binding.json").write_text(json.dumps({
    "upstream_commit": commit, "upstream_tree": tree, "build_harness_commit": builder,
    "patch_file": patch.name, "patch_sha256": patch_sha, "wasm_sha256": wasm_sha,
    "cache_key": os.environ["EDITOR_CACHE"], "applies_to_pristine_source": True,
    "cache_rebuild": False,
}, indent=2) + "\n")
print(f"Verified {len(seen)} exact editor files; native code compilation was skipped.")
print(f"Public overlay {patch.name} SHA-256 {patch_sha} applies to {commit}.")
