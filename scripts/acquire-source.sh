#!/usr/bin/env bash
set -euo pipefail

# Fetch only public, immutable source pins into a fresh CI checkout.
source_dir=$(realpath -m "${1:?source directory required}")
evidence_dir=$(realpath -m "${2:?evidence directory required}")
pin=ad61129194b6ab81250d13692797ca4657729373
tree=4e8b084c33af2204eb3065019175d87523647a3a
[[ ! -e "$source_dir" ]] || { echo "Source destination already exists" >&2; exit 2; }
mkdir -p "$evidence_dir"
export GIT_TERMINAL_PROMPT=0
git init "$source_dir"
git -C "$source_dir" remote add origin https://github.com/PCBJam/pcbjam.git
git -C "$source_dir" -c protocol.version=2 fetch --depth 1 origin "$pin"
git -C "$source_dir" -c core.autocrlf=false checkout --detach FETCH_HEAD
[[ $(git -C "$source_dir" rev-parse HEAD) == "$pin" ]]
[[ $(git -C "$source_dir" rev-parse HEAD^{tree}) == "$tree" ]]
git -C "$source_dir" -c core.autocrlf=false submodule update --init --recursive --depth 1 --jobs 2
git -C "$source_dir" submodule status --recursive | tee "$evidence_dir/submodules.txt"
if grep -qE '^[-+U]' "$evidence_dir/submodules.txt"; then
  echo "A submodule is missing or differs from its source pin" >&2
  exit 1
fi
while read -r path expected; do
  [[ $(git -C "$source_dir/$path" rev-parse HEAD) == "$expected" ]]
done <<'PINS'
kicad f8ddacd657a389c9918168ca3f7a42b49672282d
wxwidgets 101c656b8b80051c9ee82155479dec7943e883af
web/pcbjam-shared 1c51651a7839058a14586bb89b9c7339a039dc85
web/pcbjam-shared-ui 7906b3d3f327573924896526883f55b19e331e86
PINS
git -C "$source_dir" diff --exit-code
git -C "$source_dir" diff --cached --exit-code
printf '%s\n' "$pin" > "$evidence_dir/upstream-commit.txt"
printf '%s\n' "$tree" > "$evidence_dir/upstream-tree.txt"
