#!/usr/bin/env bash
set -euo pipefail

[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]]
cd "$GITHUB_WORKSPACE/fabric-electronics-lab"
case "$E2E4_PROFILE" in
  telemetry)
    sudo --preserve-env=GITHUB_ACTIONS,RUNNER_ENVIRONMENT,SOURCE_DIR,EDITOR_DIR,E2E4_EVIDENCE,E2_PROFILE_DIR,E2_TLS_DIR,E2_TELEMETRY_FIXTURE,E2_WASM_ASSET_ROOT,E2_CSP_EDITOR_DIR \
      unshare --net -- bash -ec '
        ip link set lo up
        exec runuser -u "$1" -- xvfb-run -a "$2" tests/browser/telemetry.mjs
      ' bash "$(id -un)" "$(command -v node)"
    ;;
  E2)
    sudo apt-get install -y --no-install-recommends postgresql-client-14
    minio="$E2_PROFILE_DIR/minio"
    release=RELEASE.2025-04-22T22-12-26Z
    release_url="https://github.com/minio/minio/releases/download/$release/minio.linux-amd64.$release"
    digest=53e2a2cb16c5366ea6fbbc479c19ddb4c6a0948273e752f740fb1fbf27bb817c
    curl -fsSL --retry 3 --connect-timeout 20 --max-time 180 "$release_url" -o "$minio"
    printf "%s  %s\n" "$digest" "$minio" | sha256sum --check
    printf "%s  minio.linux-amd64.%s\n" "$digest" "$release" > "$E2E4_EVIDENCE/minio-binary.sha256"
    chmod 700 "$minio"
    "$minio" --version > "$E2E4_EVIDENCE/minio-version.txt"
    export E2_S3_URL=http://127.0.0.1:9000 E2_S3_BUCKET=e2-qualification
    export E2_S3_ACCESS_KEY=electronics-ci E2_S3_SECRET_KEY=disposable-object-fixture
    MINIO_ROOT_USER="$E2_S3_ACCESS_KEY" MINIO_ROOT_PASSWORD="$E2_S3_SECRET_KEY" MINIO_BROWSER=off \
      "$minio" server --address 127.0.0.1:9000 --console-address 127.0.0.1:9001 "$E2_PROFILE_DIR/minio-data" \
      > "$E2_PROFILE_DIR/minio.log" 2>&1 &
    pid=$!
    trap 'kill "$pid" 2>/dev/null || true' EXIT
    for i in {1..30}; do
      if curl -fsS "$E2_S3_URL/minio/health/ready" >/dev/null; then break; fi
      sleep 1
    done
    if ! curl -fsS "$E2_S3_URL/minio/health/ready" >/dev/null; then
      tail -n 25 "$E2_PROFILE_DIR/minio.log"
      exit 1
    fi
    pg_dump --version > "$E2E4_EVIDENCE/pg-dump-version.txt"
    node --import tsx --test tests/control/control-plane.test.ts | tee "$E2E4_EVIDENCE/backend-ci.log"
    xvfb-run -a node --import tsx tests/browser/restore.mjs | tee "$E2E4_EVIDENCE/restore-browser.log"
    ;;
  E3)
    node --import tsx tests/control/service-smoke.ts
    xvfb-run -a node --import tsx --test tests/gateway/classroom.test.ts | tee "$E2E4_EVIDENCE/classroom-ci.log"
    ;;
  E4)
    export NATIVE_KICAD_BIN_SHA256
    NATIVE_KICAD_BIN_SHA256=$(sha256sum "$(dirname "$NATIVE_KICAD_APP_RUN")/usr/bin/kicad-cli" | cut -d' ' -f1)
    node --import tsx tests/worker/run.ts | tee "$E2E4_EVIDENCE/worker-ci.log"
    ;;
  *) exit 2 ;;
esac
