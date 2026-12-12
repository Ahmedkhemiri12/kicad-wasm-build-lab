#!/usr/bin/env bash
set -euo pipefail

[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]]
: "${SOURCE_DIR:?}" "${E2E4_EVIDENCE:?}" "${E2E4_PROFILE:?}"
origin=https://127.0.0.1:4173

python3 scripts/e05-source-audit.py "$SOURCE_DIR" "$E2E4_EVIDENCE"
git -C "$SOURCE_DIR" apply --check --index "$PWD/patches/e05-standalone-stock-data.patch"
git -C "$SOURCE_DIR" apply "$PWD/patches/e05-standalone-stock-data.patch"

# Keep navigation and social metadata same-origin. connect-src does not cover top-level links.
python3 - "$SOURCE_DIR" <<'PY'
from pathlib import Path
import sys
standalone = Path(sys.argv[1]) / "web/standalone"
replacements = [
    ("index.html", "https://demo.pcbjam.com/og/og-demo.png", "/favicon.svg", 2),
    ("src/lib/diagnostics/report-copy.ts", "https://discord.gg/ybhqJxjR3E", "/help/diagnostics", 1),
]
for file, old, new, count in replacements:
    target = standalone / file
    body = target.read_text()
    if body.count(old) != count:
        raise RuntimeError(f"Unexpected pinned standalone input: {file}")
    target.write_text(body.replace(old, new))
PY
if [[ $E2E4_PROFILE == shell ]]; then
  if [[ ${E5_SHELL_CROSS_PROBE:-0} == 1 ]]; then
    cross_probe_patch="$PWD/patches/e5-shell-cross-probe.patch"
    git -C "$SOURCE_DIR" apply --check --index "$cross_probe_patch"
    git -C "$SOURCE_DIR" apply "$cross_probe_patch"
    cp "$cross_probe_patch" "$E2E4_EVIDENCE/e5-shell-cross-probe.patch"
    (cd "$E2E4_EVIDENCE" && sha256sum e5-shell-cross-probe.patch > e5-shell-cross-probe.sha256)
  fi
  python3 fabric-electronics-lab/ci/patch-editor-shell.py "$SOURCE_DIR"
fi
git -C "$SOURCE_DIR" diff --check
git -C "$SOURCE_DIR" diff -- web/standalone > "$E2E4_EVIDENCE/standalone-overlay.patch"
if [[ $E2E4_PROFILE == shell ]]; then
  git -C "$SOURCE_DIR" rev-parse HEAD > "$E2E4_EVIDENCE/shell-editor-overlay-upstream.txt"
  git -C "$SOURCE_DIR" diff -- web/standalone/src/components/WasmTool.tsx \
    web/standalone/src/components/wasm-tool/cross-probe.ts \
    web/standalone/src/recovery/tab-census.ts > "$E2E4_EVIDENCE/shell-editor-overlay.patch"
  (cd "$E2E4_EVIDENCE" && sha256sum shell-editor-overlay.patch > shell-editor-overlay.sha256)
fi

bootstrap="$RUNNER_TEMP/e2e4-pnpm"
npm install --prefix "$bootstrap" --no-audit --no-fund --save-exact pnpm@10.33.0
export PATH="$bootstrap/node_modules/.bin:$PATH" TURBO_TELEMETRY_DISABLED=1
test "$(pnpm --version)" = 10.33.0

unset VITE_APP_URL VITE_PRODUCT_URL VITE_ERRORS_DSN VITE_PLAUSIBLE_SRC
export VITE_API_BASE_URL="$origin" VITE_BACKEND=reference
export VITE_GIT_SHA=ad61129194b6ab81250d13692797ca4657729373
export VITE_PROJECT_SOURCE=remote VITE_DOC_SOURCE=api VITE_LIBS_SOURCE=remote VITE_MODELS_SOURCE=off
csp_editor="$E2_PROFILE_DIR/csp-editor"
node fabric-electronics-lab/ci/prepare-csp-sidecar.mjs "$EDITOR_DIR" "$csp_editor" "$E2E4_EVIDENCE"
echo "E2_CSP_EDITOR_DIR=$csp_editor" >> "$GITHUB_ENV"
asset_manifest_digest=$(sha256sum "$E2E4_EVIDENCE/csp-editor-artifacts.json" | cut -d' ' -f1)
export VITE_WASM_ROOT="/wasm/$asset_manifest_digest" VITE_YJS_PROVIDER=none
echo "E2_WASM_ASSET_ROOT=$VITE_WASM_ROOT" >> "$GITHUB_ENV"
export VITE_REPO_URL="$origin/help/source" VITE_DOCS_URL="$origin/help" VITE_LANDING_URL="$origin/help/about"
if [[ $E2E4_PROFILE == telemetry ]]; then
  export VITE_YJS_PROVIDER=hocuspocus VITE_YJS_ENDPOINT=wss://127.0.0.1:4173/e2-telemetry-sync
  export VITE_ALLOW_USER_OVERRIDE=1
elif [[ $E2E4_PROFILE == shell ]]; then
  export VITE_ELECTRONICS_SHELL=1 VITE_YJS_PROVIDER=hocuspocus VITE_DOC_SOURCE=ydoc
  export VITE_YJS_ENDPOINT=wss://127.0.0.1:4173/api/v1/classroom/ws VITE_YJS_TOKEN=electronics-cookie-session
fi
printf 'origin=%s\nwebsocket=%s\nprovider=%s\nwasm_root=%s\n' "$origin" "${VITE_YJS_ENDPOINT:-}" "$VITE_YJS_PROVIDER" "$VITE_WASM_ROOT" > "$E2E4_EVIDENCE/frontend-config.txt"
{
  pnpm --dir "$SOURCE_DIR/web" install --frozen-lockfile
  pnpm --dir "$SOURCE_DIR/web" exec turbo run build --filter=@pcbjam/standalone --env-mode=loose
} 2>&1 | tee "$E2E4_EVIDENCE/standalone-build.log"
test -s "$SOURCE_DIR/web/standalone/dist/index.html"
