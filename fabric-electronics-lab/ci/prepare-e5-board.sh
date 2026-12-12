#!/usr/bin/env bash
set -euo pipefail

[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]]
: "${E5_E6_EVIDENCE:?}" "${NATIVE_KICAD_APP_RUN:?}"
export E5_BENCHMARK_DIR="$RUNNER_TEMP/fab-r4-ready"
if [[ ${E5_ASSET_TRANSPORT:-raw} == git ]]; then
  export E5_KICAD_GIT_CACHE="$RUNNER_TEMP/fab-r4-library-source"
fi
export NATIVE_KICAD_BIN_SHA256
NATIVE_KICAD_BIN_SHA256=$(sha256sum "$(dirname "$NATIVE_KICAD_APP_RUN")/usr/bin/kicad-cli" | cut -d' ' -f1)

cd fabric-electronics-lab
{
  if [[ ${E5_BENCHMARK_CACHE_HIT:-false} != true ]]; then
    status=0
    if node --import tsx ../benchmarks/fab-r4/generate.ts "$E5_BENCHMARK_DIR"; then
      node --import tsx tests/benchmark/fill.ts || status=$?
    else
      status=$?
    fi
    if (( status != 0 )); then
      if [[ -d $E5_BENCHMARK_DIR ]]; then cp -a "$E5_BENCHMARK_DIR" "$E5_E6_EVIDENCE/benchmark-source"; fi
      exit "$status"
    fi
    cp "$E5_E6_EVIDENCE"/zone-fill-*.json "$E5_BENCHMARK_DIR/"
    (
      cd "$E5_BENCHMARK_DIR"
      find . -type f ! -name SOURCE-SHA256SUMS -print0 | LC_ALL=C sort -z | xargs -r -0 sha256sum > SOURCE-SHA256SUMS
    )
  fi
  (cd "$E5_BENCHMARK_DIR" && sha256sum -c SOURCE-SHA256SUMS)
  cp -a "$E5_BENCHMARK_DIR" "$E5_E6_EVIDENCE/benchmark-source"
  echo "E5_BENCHMARK_DIR=$E5_BENCHMARK_DIR" >> "$GITHUB_ENV"
} 2>&1 | tee "$E5_E6_EVIDENCE/benchmark-preparation.log"
