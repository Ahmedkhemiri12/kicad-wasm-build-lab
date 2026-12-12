#!/usr/bin/env python3
"""Record scoped build evidence without treating a source label as runtime proof."""
import datetime
import hashlib
import json
import os
import pathlib
import platform
import shutil
import subprocess
import sys

source = pathlib.Path(sys.argv[1]).resolve()
evidence = pathlib.Path(sys.argv[2]).resolve()
stage = sys.argv[3] if len(sys.argv) > 3 else "before"
if stage not in ("before", "after"):
    raise SystemExit("stage must be before or after")
evidence.mkdir(parents=True, exist_ok=True)


def command(args, cwd=None):
    try:
        result = subprocess.run(args, cwd=cwd, text=True, capture_output=True, timeout=30)
        return {"exit_code": result.returncode, "stdout": result.stdout.strip(),
                "stderr": result.stderr.strip()[:4000]}
    except (OSError, subprocess.TimeoutExpired) as exc:
        return {"error": str(exc)}


def sha(path):
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


meminfo = {}
if pathlib.Path("/proc/meminfo").exists():
    for line in pathlib.Path("/proc/meminfo").read_text().splitlines():
        key, value = line.split(":", 1)
        if key in ("MemTotal", "MemAvailable", "SwapTotal", "SwapFree"):
            meminfo[key] = value.strip()
context_keys = ("GITHUB_REPOSITORY", "GITHUB_SHA", "GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT",
                "GITHUB_WORKFLOW", "RUNNER_OS", "RUNNER_ARCH", "ImageOS", "ImageVersion")
record = {
    "schema_version": 1,
    "recorded_at_utc": datetime.datetime.now(datetime.timezone.utc).isoformat(),
    "stage": stage,
    "profile": "editor-only-native-release-3d-off-wasm-opt-off-j2",
    "scope": "source compilation experiment; browser and native round-trip unqualified",
    "e0_qualified": False,
    "effective_runtime_version": None,
    "context": {key: os.environ[key] for key in context_keys if key in os.environ},
    "platform": platform.platform(), "cpu_count": os.cpu_count(), "memory": meminfo,
    "disk": dict(zip(("total", "used", "free"), shutil.disk_usage(evidence))),
    "source": {
        "commit": command(["git", "rev-parse", "HEAD"], source),
        "tree": command(["git", "rev-parse", "HEAD^{tree}"], source),
        "submodules": command(["git", "submodule", "status", "--recursive"], source),
        "tracked_changes": command(["git", "status", "--porcelain", "--untracked-files=no"], source),
    },
    "tools": {tool: command([tool, "--version"]) for tool in ("git", "cmake", "ninja", "node", "python3")},
    "requested_settings": {"DEBUG_BUILD": "0", "PARALLEL_JOBS": "2", "BUILD_3D_VIEWER": "OFF",
                           "KICAD_WASM_OPT": "off", "CCACHE_DISABLE": "1"},
}
sdk = source / "tools/emsdk"
if (sdk / "upstream/emscripten/emcc").exists():
    record["tools"]["emcc"] = command([str(sdk / "upstream/emscripten/emcc"), "--version"])
configs = []
for path in sorted((source / "build-wasm").glob("**/CMakeCache.txt")):
    if path.is_file():
        lines = [line for line in path.read_text(errors="replace").splitlines()
                 if any(key in line for key in ("CMAKE_BUILD_TYPE:", "CMAKE_CXX_FLAGS", "CMAKE_C_FLAGS",
                                                "INTERPROCEDURAL_OPTIMIZATION", "KICAD_BUILD_3D_VIEWER:",
                                                "KICAD_BUILD_3D_VIEWER_WASM:"))]
        configs.append({"path": str(path.relative_to(source)), "sha256": sha(path), "flags": lines})
record["generated_cmake_settings"] = configs
(evidence / f"provenance-{stage}.json").write_text(json.dumps(record, indent=2) + "\n")
print(json.dumps({"stage": stage, "source_commit": record["source"]["commit"].get("stdout"),
                  "free_disk_bytes": record["disk"]["free"], "e0_qualified": False}))
