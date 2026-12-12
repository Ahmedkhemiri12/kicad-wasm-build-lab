#!/usr/bin/env bash
set -euo pipefail

[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]]
: "${E5_E6_EVIDENCE:?}" "${E5_PROFILE:?}" "${NATIVE_KICAD_APP_RUN:?}"
export NATIVE_KICAD_BIN_SHA256
NATIVE_KICAD_BIN_SHA256=$(sha256sum "$(dirname "$NATIVE_KICAD_APP_RUN")/usr/bin/kicad-cli" | cut -d' ' -f1)
cd fabric-electronics-lab
{
  case "$E5_PROFILE" in
    shell-fixes) xvfb-run -a node --import tsx --test tests/shell/cross-probe.test.ts ;;
    board) node --import tsx tests/benchmark/qualify.ts ;;
    benchmark) xvfb-run -a node --import tsx tests/benchmark/qualify.ts ;;
    mechanical) node --import tsx tests/mcad/e6.ts ;;
    kernel) node --import tsx tests/mcad/e6-kernel.ts ;;
    *) exit 2 ;;
  esac
} 2>&1 | tee "$E5_E6_EVIDENCE/$E5_PROFILE.log"
