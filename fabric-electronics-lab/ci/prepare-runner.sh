#!/usr/bin/env bash
set -euo pipefail

[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]]
npm ci --no-audit --no-fund --prefix fabric-electronics-lab
profile=$(mktemp -d "$RUNNER_TEMP/e2e4-${E2E4_PROFILE}.XXXXXX")
jwt=$(openssl rand -hex 48)
echo "::add-mask::$jwt"
{
  echo "E2_PROFILE_DIR=$profile"
  echo "E2_TLS_DIR=$profile/tls"
  echo "E2_JWT_SECRET=$jwt"
  echo "E2_BROWSER_CHECKPOINT=$profile/restored-checkpoint.json"
  echo "E2_OBJECT_DIR=$profile/local-cas"
  echo "E2_FIXTURE_DIR=$GITHUB_WORKSPACE/fixtures/e05/a"
  echo "E2_TELEMETRY_FIXTURE=$GITHUB_WORKSPACE/fixtures/e05/c"
  echo "E2_RECEIPTS_DIR=$E2E4_EVIDENCE"
  echo "E3_RECEIPTS_DIR=$E2E4_EVIDENCE"
  echo "E4_EVIDENCE=$E2E4_EVIDENCE"
  echo "E4S_SHELL_DIST=$profile/shell-dist"
} >> "$GITHUB_ENV"
cp fabric-electronics-lab/package-lock.json "$E2E4_EVIDENCE/lab-package-lock.json"
node --version > "$E2E4_EVIDENCE/node-version.txt"

if [[ $E2E4_PROFILE == telemetry || $E2E4_PROFILE == E2 || $E2E4_PROFILE == E3 || $E2E4_PROFILE == shell ]]; then
  (
    cd fabric-electronics-lab
    npx --no-install playwright install --with-deps chromium firefox
  )
  sudo apt-get install -y --no-install-recommends xvfb xauth libgl1-mesa-dri libglx-mesa0
fi

if [[ $E2E4_PROFILE == E4 || $E2E4_PROFILE == hygiene || $E2E4_PROFILE == catalog || $E2E4_PROFILE == worker || $E2E4_PROFILE == shell ]]; then
  sudo apt-get update
  sudo apt-get install -y --no-install-recommends bubblewrap
fi
if [[ $E2E4_PROFILE == worker || $E2E4_PROFILE == shell ]]; then
  sudo apt-get install -y --no-install-recommends ngspice librsvg2-bin
fi

if [[ $E2E4_PROFILE == E3 ]]; then
  npm ci --no-audit --no-fund --prefix "$SOURCE_DIR/tests"
fi
if [[ $E2E4_PROFILE == telemetry || $E2E4_PROFILE == E2 || $E2E4_PROFILE == shell ]]; then
  mkdir -m 700 "$profile/tls"
  openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=127.0.0.1 \
    -addext subjectAltName=IP:127.0.0.1 -keyout "$profile/tls/key.pem" \
    -out "$profile/tls/cert.pem" 2>/dev/null
  chmod 600 "$profile/tls/key.pem"
fi
