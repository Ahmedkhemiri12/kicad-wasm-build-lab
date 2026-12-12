#!/usr/bin/env bash
# Prepare only an ephemeral GitHub-hosted Ubuntu runner. Never run on a laptop.
# Usage: bash scripts/prepare-runner.sh SOURCE_DIR EVIDENCE_DIR
set -Eeuo pipefail

if [[ $# != 2 ]]; then
  echo "Usage: $0 SOURCE_DIR EVIDENCE_DIR" >&2
  exit 2
fi
if [[ ${GITHUB_ACTIONS:-} != true || ${RUNNER_ENVIRONMENT:-} != github-hosted ]]; then
  echo "This preparation script requires an ephemeral GitHub-hosted runner." >&2
  exit 2
fi

src=$(realpath -e -- "$1")
workspace=$(realpath -e -- "${GITHUB_WORKSPACE:?}")
case "$src/" in "$workspace/"*) ;; *) echo "Source must be inside GITHUB_WORKSPACE." >&2; exit 2 ;; esac
mkdir -p -- "$2"
evidence=$(realpath -e -- "$2")
exec > >(tee "$evidence/prepare-runner.log") 2>&1

# The original Docker build uses Ubuntu 22.04; keep its package/toolchain ABI.
source /etc/os-release
if [[ $ID != ubuntu || $VERSION_ID != 22.04 || $(uname -m) != x86_64 ]]; then
  echo "Expected Ubuntu 22.04 x86_64." >&2
  exit 2
fi

{
  date -u +%FT%TZ
  uname -a
  nproc
  free -b
  df -B1 "$workspace"
} | tee "$evidence/runner-before.txt"

# These are preinstalled, unrelated SDKs on this disposable hosted image.
# The fixed whitelist is deliberate; no source, home-directory, or user disk
# cleanup is performed. Available disk is measured, not assumed to be 50+ GiB.
for unused_sdk in \
  /usr/share/dotnet \
  /usr/local/lib/android \
  /opt/ghc \
  /usr/local/.ghcup \
  /opt/hostedtoolcache/CodeQL; do
  if [[ -d $unused_sdk ]]; then
    sudo -n du -sh -- "$unused_sdk"
    sudo -n rm -rf -- "$unused_sdk"
  fi
done

# Derived from the pinned upstream docker/Dockerfile. build-essential, time,
# and zstd support the native host build and its evidence/cache packaging.
packages=(
  build-essential cmake autoconf automake libtool meson ninja-build pkg-config
  curl git python3 python3-dev protobuf-compiler swig unixodbc-dev ccache rsync
  xz-utils unzip patch time zstd ca-certificates
)
sudo -n apt-get -o Acquire::Retries=3 update
sudo -n env DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::Retries=3 install -y --no-install-recommends "${packages[@]}"
sudo -n apt-get clean
dpkg-query -W -f='${binary:Package}\t${Version}\n' "${packages[@]}" > "$evidence/packages.tsv"

# Version and archive digest come from the already-verified upstream pin.
source "$src/scripts/common/versions.sh"
[[ $EMSCRIPTEN_VERSION == 6.0.6 ]]
[[ $EMSDK_TARBALL_SHA256 == ce6a639f150493bb827a809ff20bcf727dffba2cfb28b019e14d59a6b7ead26e ]]
export EMSDK="$src/tools/emsdk"
if [[ ! -x $EMSDK/emsdk ]]; then
  archive="$evidence/emsdk-${EMSCRIPTEN_VERSION}.tar.gz"
  curl --fail --location --retry 5 --retry-all-errors \
    "https://github.com/emscripten-core/emsdk/archive/refs/tags/${EMSCRIPTEN_VERSION}.tar.gz" \
    --output "$archive"
  printf '%s  %s\n' "$EMSDK_TARBALL_SHA256" "$archive" | sha256sum --check -
  mkdir -p "$EMSDK"
  tar -xzf "$archive" -C "$EMSDK" --strip-components=1
  rm -- "$archive"
fi
(cd "$EMSDK" && ./emsdk install "$EMSCRIPTEN_VERSION" && ./emsdk activate "$EMSCRIPTEN_VERSION")

# Upstream's CMake invocation refers to this exact cache/sysroot location.
# Setting EM_CACHE to build-wasm/emcache would leave its explicit zlib paths
# pointing to a different directory on the native build path.
export EM_CACHE="$EMSDK/upstream/emscripten/cache"
set +u
source "$EMSDK/emsdk_env.sh"
set -u
# SDK activation deliberately clears EM_CACHE; restore it afterwards.
export EM_CACHE="$EMSDK/upstream/emscripten/cache"
{
  emcc --version
  cmake --version
  ninja --version
  node --version
  autoconf --version
} | tee "$evidence/toolchain.txt"

if [[ -n ${GITHUB_ENV:-} ]]; then
  printf 'EMSDK=%s\nEM_CACHE=%s\n' "$EMSDK" "$EM_CACHE" >> "$GITHUB_ENV"
fi
{
  date -u +%FT%TZ
  free -b
  df -B1 "$workspace"
  du -sh "$EMSDK"
} | tee "$evidence/runner-prepared.txt"
