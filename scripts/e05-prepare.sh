#!/usr/bin/env bash
# Build the pinned frontend only. The WASM binaries are verified by the preceding step.
set -euo pipefail

[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]]
: "${SOURCE_DIR:?}" "${E05_EVIDENCE:?}" "${E05_ORIGIN:?}" "${GATE:?}"
mkdir -p "$E05_EVIDENCE"
bootstrap="$RUNNER_TEMP/qualification-pnpm"
npm install --prefix "$bootstrap" --no-audit --no-fund --save-exact pnpm@10.33.0
export PATH="$bootstrap/node_modules/.bin:$PATH"
export TURBO_TELEMETRY_DISABLED=1
pnpm="$bootstrap/node_modules/.bin/pnpm"
test "$("$pnpm" --version)" = 10.33.0

export VITE_API_BASE_URL="$E05_ORIGIN"
unset VITE_APP_URL
export VITE_GIT_SHA=ad61129194b6ab81250d13692797ca4657729373
export VITE_BACKEND=reference
export VITE_PROJECT_SOURCE=remote VITE_DOC_SOURCE=api
export VITE_LIBS_SOURCE=remote VITE_MODELS_SOURCE=off
export VITE_WASM_ROOT=/wasm
export VITE_YJS_PROVIDER=none
if [[ $GATE == C ]]; then
  export VITE_YJS_PROVIDER=hocuspocus
  export VITE_YJS_ENDPOINT="ws://127.0.0.1:4173/e05-sync"
  export VITE_ALLOW_USER_OVERRIDE=1
fi

run_with_log() {
  set +e
  "$@" 2>&1 | tee -a "$E05_EVIDENCE/standalone-build.log"
  local result=("${PIPESTATUS[@]}")
  set -e
  (( result[0] == 0 && result[1] == 0 ))
}

python3 scripts/e05-source-audit.py "$SOURCE_DIR" "$E05_EVIDENCE"
# The cached runner build embeds its checkout prefix. Use KiCad's runtime
# data-directory override to match the standalone's existing MEMFS icon path.
runtime_patch="$PWD/patches/e05-standalone-stock-data.patch"
git -C "$SOURCE_DIR" apply --check --index "$runtime_patch"
git -C "$SOURCE_DIR" apply "$runtime_patch"
cp "$runtime_patch" "$E05_EVIDENCE/corresponding-source/"
sha256sum patches/e05-standalone-stock-data.patch | tee "$E05_EVIDENCE/corresponding-source/standalone-stock-data.sha256"
env | LC_ALL=C sort | grep -E '^VITE_(API_BASE_URL|GIT_SHA|BACKEND|PROJECT_SOURCE|DOC_SOURCE|LIBS_SOURCE|MODELS_SOURCE|WASM_ROOT|YJS_PROVIDER|YJS_ENDPOINT|ALLOW_USER_OVERRIDE)=' > "$E05_EVIDENCE/frontend-config.txt"
run_with_log "$pnpm" --dir "$SOURCE_DIR/web" install --frozen-lockfile
run_with_log "$pnpm" --dir "$SOURCE_DIR/web" exec turbo run build --filter=@pcbjam/standalone --env-mode=loose
test -s "$SOURCE_DIR/web/standalone/dist/index.html"
printf 'Standalone production build completed. The editor WASM was restored from cache.\n' | tee -a "$E05_EVIDENCE/standalone-build.log"
