#!/usr/bin/env bash
# Compile the pinned merged schematic/PCB editor on the free hosted runner.
# Usage: bash scripts/build-editor.sh SOURCE_DIR EVIDENCE_DIR [all|deps|editor]
# This is a compilation experiment, not full E0/runtime qualification.
set -Eeuo pipefail

if [[ $# -lt 2 || $# -gt 3 ]]; then
  echo "Usage: $0 SOURCE_DIR EVIDENCE_DIR [all|deps|editor]" >&2
  exit 2
fi
if [[ ${GITHUB_ACTIONS:-} != true || ${RUNNER_ENVIRONMENT:-} != github-hosted ]]; then
  echo "This build script requires an ephemeral GitHub-hosted runner." >&2
  exit 2
fi
mode=${3:-all}
case "$mode" in all|deps|editor) ;; *) echo "Unknown build mode: $mode" >&2; exit 2 ;; esac
src=$(realpath -e -- "$1")
workspace=$(realpath -e -- "${GITHUB_WORKSPACE:?}")
case "$src/" in "$workspace/"*) ;; *) echo "Source must be inside GITHUB_WORKSPACE." >&2; exit 2 ;; esac
mkdir -p -- "$2"
evidence=$(realpath -e -- "$2")
[[ $(git -C "$src" rev-parse HEAD) == ad61129194b6ab81250d13692797ca4657729373 ]]

export EMSDK="$src/tools/emsdk"
export EM_CACHE="$EMSDK/upstream/emscripten/cache"
export DEBUG_BUILD=0 BUILD_3D_VIEWER=OFF KICAD_WASM_OPT=off
export JOBS=2 PARALLEL_JOBS=2 CMAKE_BUILD_PARALLEL_LEVEL=2 EMCC_CORES=2
export KICAD_NO_MONITOR=1 KICAD_LOG_NESTED=1
# A first cold compilation gets no benefit from retaining a large ccache.
export CCACHE_DISABLE=1
set +u
source "$EMSDK/emsdk_env.sh"
set -u
export EM_CACHE="$EMSDK/upstream/emscripten/cache"
cd "$src"

started=$(date -u +%FT%TZ)
stage=initializing
monitor_pid=
resource_snapshot() {
  date -u +%FT%TZ
  free -b
  df -B1 "$src"
}
finish() {
  result=$?
  trap - EXIT
  if [[ -n $monitor_pid ]]; then
    kill "$monitor_pid" 2>/dev/null || true
    wait "$monitor_pid" 2>/dev/null || true
  fi
  resource_snapshot > "$evidence/resources-final.txt" || true
  SRC="$src" EVIDENCE="$evidence" STARTED="$started" MODE="$mode" \
    STAGE="$stage" RESULT="$result" python3 - <<'PY' || true
import json, os, pathlib, shutil, datetime
evidence = pathlib.Path(os.environ['EVIDENCE'])
src = pathlib.Path(os.environ['SRC'])
receipt = {
    'profile': 'editor-release-3d-off-wasm-opt-off-j2-v1',
    'mode': os.environ['MODE'], 'last_stage': os.environ['STAGE'],
    'exit_code': int(os.environ['RESULT']), 'started_utc': os.environ['STARTED'],
    'finished_utc': datetime.datetime.now(datetime.timezone.utc).isoformat(),
    'e0_qualified': False,
    'runtime_tested': False,
    'build_type': 'upstream Release',
    'jobs': 2, 'viewer_3d': False, 'explicit_postlink_wasm_opt': False,
    'note': 'CMake may append its own Release flags. Generated flags are retained. Timing maximum RSS is per process; resource sampling is host-wide.'
}
(evidence / 'build-command.json').write_text(json.dumps(receipt, indent=2) + '\n')
# Small generated configuration evidence is useful even when compilation fails.
# Do not copy object files, compiler caches, or toolchain installation state.
root = src / 'build-wasm' / 'kicad-kicad_editor'
for pattern in ('CMakeCache.txt', '**/flags.make', '**/link.txt'):
    for path in root.glob(pattern):
        if path.is_file() and path.stat().st_size <= 2 * 1024 * 1024:
            target = evidence / 'generated-config' / path.relative_to(root)
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(path, target)
PY
  exit "$result"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
resource_snapshot > "$evidence/resources-initial.txt"
(
  while true; do
    resource_snapshot
    sleep 30
  done
) > "$evidence/resources-sampled.txt" 2>&1 &
monitor_pid=$!

run_stage() {
  stage=$1
  shift
  printf 'Starting stage %s at %s\n' "$stage" "$(date -u +%FT%TZ)"
  printf '%q ' "$@" > "$evidence/${stage}.command.txt"
  printf '\n' >> "$evidence/${stage}.command.txt"
  set +e
  /usr/bin/time -v -o "$evidence/${stage}.time.txt" "$@" 2>&1 | tee "$evidence/${stage}.log"
  pipeline_results=("${PIPESTATUS[@]}")
  command_result=${pipeline_results[0]}
  set -e
  printf '%s\n' "$command_result" > "$evidence/${stage}.exit-code.txt"
  # A full filesystem can make tee fail even if the build child exits cleanly.
  if [[ $command_result == 0 && ${pipeline_results[1]} != 0 ]]; then
    return "${pipeline_results[1]}"
  fi
  return "$command_result"
}

if [[ $mode == all || $mode == deps ]]; then
  # 3D OFF omits the viewer; the editor's dependency graph still requires OCC.
  run_stage dependencies bash "$src/scripts/deps/build-all-deps.sh" --with-occ
fi
if [[ $mode == deps ]]; then
  stage=dependencies-complete
  exit 0
fi

# Exporting DEBUG_BUILD=0 before the child starts makes dependencies, wxWidgets,
# KiCad core and out-of-CMake embind TUs agree on their Release ABI. The upstream
# script handles JSPI, native WASM exceptions, pthreads and PCH flags unchanged.
run_stage editor bash "$src/scripts/kicad/build-kicad_editor.sh" --release -j 2

stage=collect-output
build="$src/build-wasm/kicad-kicad_editor"
output="$src/build-wasm/output"
mkdir -p "$output"
cp "$build/kicad_editor/kicad_editor.js" "$output/"
cp "$build/kicad_editor/kicad_editor.wasm" "$output/"
cp "$build/resources/images.tar.gz" "$output/"
cp "$src/wxwidgets/build/wasm/wx.js" "$output/"
cp "$src/wxwidgets/build/wasm/wx-dom.js" "$output/"
# Keep emitted sidecars if the pinned toolchain creates them; none is invented.
for sidecar in "$build/kicad_editor/"kicad_editor*.worker.js \
               "$build/kicad_editor/"kicad_editor*.wasm.map; do
  [[ ! -f $sidecar ]] || cp "$sidecar" "$output/"
done
run_stage postprocess node "$src/scripts/common/patch-env-shim.mjs" "$output/kicad_editor.js"
stage=editor-compile-complete
sha256sum "$output/"* > "$evidence/editor-output.sha256"
du -sh "$output" "$src/build-wasm" > "$evidence/build-sizes.txt"
echo "Editor compilation and ENV postprocessing completed; browser E0 checks remain separate."
