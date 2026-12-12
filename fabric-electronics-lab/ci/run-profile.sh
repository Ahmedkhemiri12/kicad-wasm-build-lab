#!/usr/bin/env bash
set -euo pipefail

[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]]
cd "$GITHUB_WORKSPACE/fabric-electronics-lab"
case "$E2E4_PROFILE" in
  telemetry)
    sudo --preserve-env=GITHUB_ACTIONS,RUNNER_ENVIRONMENT,SOURCE_DIR,EDITOR_DIR,E2E4_EVIDENCE,E2_PROFILE_DIR,E2_TLS_DIR,E2_TELEMETRY_FIXTURE \
      unshare --net -- bash -ec '
        ip link set lo up
        exec runuser -p -u "$1" -- xvfb-run -a "$2" tests/browser/telemetry.mjs
      ' bash "$(id -un)" "$(command -v node)"
    ;;
  E2)
    sudo apt-get install -y --no-install-recommends postgresql-client-14
    image=quay.io/minio/minio:RELEASE.2025-04-22T22-12-26Z
    docker pull "$image"
    docker image inspect --format='{{index .RepoDigests 0}}' "$image" > "$E2E4_EVIDENCE/minio-image.txt"
    container="electronics-minio-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
    export E2_S3_URL=http://127.0.0.1:9000 E2_S3_BUCKET=e2-qualification
    export E2_S3_ACCESS_KEY=electronics-ci E2_S3_SECRET_KEY=disposable-object-fixture
    docker run -d --name "$container" -p 127.0.0.1:9000:9000 -e MINIO_ROOT_USER="$E2_S3_ACCESS_KEY" \
      -e MINIO_ROOT_PASSWORD="$E2_S3_SECRET_KEY" -e MINIO_BROWSER=off "$image" server /data
    for i in {1..30}; do
      if curl -fsS "$E2_S3_URL/minio/health/ready" >/dev/null; then break; fi
      sleep 1
    done
    curl -fsS "$E2_S3_URL/minio/health/ready" >/dev/null
    pg_dump --version > "$E2E4_EVIDENCE/pg-dump-version.txt"
    node --import tsx --test tests/control/control-plane.test.ts | tee "$E2E4_EVIDENCE/backend-ci.log"
    xvfb-run -a node --import tsx tests/browser/restore.mjs | tee "$E2E4_EVIDENCE/restore-browser.log"
    ;;
  E3)
    xvfb-run -a node --import tsx --test tests/gateway/classroom.test.ts | tee "$E2E4_EVIDENCE/classroom-ci.log"
    ;;
  E4)
    export NATIVE_KICAD_BIN_SHA256
    NATIVE_KICAD_BIN_SHA256=$(sha256sum "$(dirname "$NATIVE_KICAD_APP_RUN")/usr/bin/kicad-cli" | cut -d' ' -f1)
    node --import tsx tests/worker/run.ts | tee "$E2E4_EVIDENCE/worker-ci.log"
    ;;
  *) exit 2 ;;
esac
