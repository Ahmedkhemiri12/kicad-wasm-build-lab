#!/usr/bin/env bash
# Verify the official KiCad AppImage before extracting the native CLI for CI.
set -euo pipefail

if [[ ${GITHUB_ACTIONS:-} != true || ${RUNNER_ENVIRONMENT:-} != github-hosted ]]; then
  echo 'Native reference preparation requires a disposable GitHub-hosted runner.' >&2
  exit 2
fi
[[ $(uname -m) == x86_64 ]]

evidence=$(realpath -m -- "${1:?evidence directory required}")
mkdir -p -- "$evidence"
work=$(mktemp -d -- "${RUNNER_TEMP:?}/kicad-native-10.0.7.XXXXXX")
cd "$work"

appimage=kicad-10.0.7-x86_64-lite.AppImage
mirrors=(https://mirrors.mit.edu/kicad/appimage/stable
         https://kicad-downloads.s3.cern.ch/appimage/stable
         https://mirrors.aliyun.com/kicad/appimage/stable)
archive_digest=3c6067b03e2e6eb7b3e17f63f6d57c2937a19c39d585edd0c0a8d0bebaec8969
minisign_url=https://github.com/jedisct1/minisign/releases/download/2.0.1/minisign-2.0.1-linux.tar.gz
minisign_digest=a6e6f0eb5affcd13b730fcd04acc0537c9260ef03eee0b510af2c35255c4273d
# https://gitlab.com/kicad/packaging/kicad-appimage/-/raw/main/keys/dev.pub
public_key=RWSyix0AVvjWQGZChX64ywBpE5XqV1Eg+ZXYHR3Y27md9EoZ0AtVr9i9
fetch=(curl --fail --location --silent --show-error --retry 3 --retry-all-errors
       --connect-timeout 20 --max-time 180 --retry-max-time 360)

echo 'Fetching the pinned Minisign verifier'
"${fetch[@]}" --output minisign.tar.gz "$minisign_url"
printf '%s  minisign.tar.gz\n' "$minisign_digest" | sha256sum --check
tar --warning=no-unknown-keyword -xzf minisign.tar.gz -- minisign-linux/x86_64/minisign

mirror_fetch=(curl --fail --location --silent --show-error --retry 1 --retry-all-errors
              --connect-timeout 10 --max-time 90 --retry-max-time 120)
mirror=
for candidate in "${mirrors[@]}"; do
  echo "Fetching the pinned KiCad archive and signature from $candidate"
  if "${mirror_fetch[@]}" --output "$appimage.minisig" "$candidate/$appimage.minisig" &&
     "${mirror_fetch[@]}" --output "$appimage.tar" "$candidate/$appimage.tar"; then
    mirror=$candidate
    break
  fi
done
[[ -n $mirror ]] || { echo 'No pinned-release mirror was reachable'; exit 1; }
printf '%s  %s.tar\n' "$archive_digest" "$appimage" | sha256sum --check
tar -xf "$appimage.tar" -- "$appimage"
./minisign-linux/x86_64/minisign -Vm "$appimage" -P "$public_key" \
  2>&1 | tee "$evidence/signature-verification.txt"
sha256sum "$appimage" "$appimage.minisig" > "$evidence/extracted-distribution.sha256"
printf '%s  %s.tar\n%s  minisign-2.0.1-linux.tar.gz\n' \
  "$archive_digest" "$appimage" "$minisign_digest" > "$evidence/downloads.sha256"
printf '%s\n' "$mirror/$appimage.tar" "$mirror/$appimage.minisig" "$minisign_url" \
  > "$evidence/download-urls.txt"
printf '%s\n' "$public_key" > "$evidence/minisign-public-key.txt"

chmod u+x "$appimage"
./"$appimage" --appimage-extract 2>&1 | tee "$evidence/appimage-extract.log"
mapfile -t entrypoints < <(find "$work" -mindepth 1 -maxdepth 2 -name AppRun -xtype f)
if [[ ${#entrypoints[@]} != 1 || ! -x ${entrypoints[0]} ]]; then
  echo 'KiCad AppImage extraction did not yield one executable AppRun.' >&2
  exit 1
fi
printf 'apprun=%s\n' "${entrypoints[0]}" >> "${GITHUB_OUTPUT:?}"
