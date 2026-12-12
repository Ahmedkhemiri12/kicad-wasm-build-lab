#!/usr/bin/env bash
set -euo pipefail

[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]]
: "${E2E4_PROFILE:?}" "${E4S_EVIDENCE:?}"
if [[ $E2E4_PROFILE != load ]]; then
  : "${NATIVE_KICAD_APP_RUN:?}"
  export NATIVE_KICAD_BIN_SHA256
  NATIVE_KICAD_BIN_SHA256=$(sha256sum "$(dirname "$NATIVE_KICAD_APP_RUN")/usr/bin/kicad-cli" | cut -d' ' -f1)
fi

cd fabric-electronics-lab
{
  case "$E2E4_PROFILE" in
    hygiene)
      node --import tsx tests/worker/run.ts
      node --import tsx tests/hygiene/run.ts
      ;;
    catalog) node --import tsx tests/catalog/run.ts ;;
    worker)
      dpkg-query -W ngspice librsvg2-bin > "$E4S_EVIDENCE/worker-package-versions.txt"
      node --import tsx tests/worker/e4s-jobs.ts
      ;;
    shell) xvfb-run -a node --import tsx --test tests/shell/workspace.test.ts ;;
    load) node --import tsx --test tests/load/classroom-soak.test.ts ;;
    *) exit 2 ;;
  esac
} 2>&1 | tee "$E4S_EVIDENCE/$E2E4_PROFILE.log"
