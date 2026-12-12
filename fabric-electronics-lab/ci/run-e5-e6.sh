#!/usr/bin/env bash
set -euo pipefail

[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]]
: "${E5_E6_EVIDENCE:?}" "${E5_PROFILE:?}" "${NATIVE_KICAD_APP_RUN:?}"
export NATIVE_KICAD_BIN_SHA256
NATIVE_KICAD_BIN_SHA256=$(sha256sum "$(dirname "$NATIVE_KICAD_APP_RUN")/usr/bin/kicad-cli" | cut -d' ' -f1)
export E5_BENCHMARK_DIR="$RUNNER_TEMP/fab-r4-$E5_PROFILE"

cd fabric-electronics-lab
{
  if [[ $E5_PROFILE == board || $E5_PROFILE == benchmark || $E5_PROFILE == mechanical ]]; then
    preparation_status=0
    if node --import tsx ../benchmarks/fab-r4/generate.ts "$E5_BENCHMARK_DIR"; then
      node --import tsx tests/benchmark/fill.ts || preparation_status=$?
    else
      preparation_status=$?
    fi
    if [[ -d $E5_BENCHMARK_DIR ]]; then
      cp -a "$E5_BENCHMARK_DIR" "$E5_E6_EVIDENCE/benchmark-source"
    fi
    if (( preparation_status != 0 )); then exit "$preparation_status"; fi
  fi
  case "$E5_PROFILE" in
    shell-fixes) xvfb-run -a node --import tsx --test tests/shell/cross-probe.test.ts ;;
    board) node --import tsx tests/benchmark/qualify.ts ;;
    benchmark) xvfb-run -a node --import tsx tests/benchmark/qualify.ts ;;
    mechanical) node --import tsx tests/mcad/e6.ts ;;
    kernel) node --import tsx tests/mcad/e6-kernel.ts ;;
    *) exit 2 ;;
  esac
} 2>&1 | tee "$E5_E6_EVIDENCE/$E5_PROFILE.log"
