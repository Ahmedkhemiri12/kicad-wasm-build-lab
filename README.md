# KiCad WASM build lab

A small, independent build harness for testing whether the public PCBJam KiCad
editor can compile on a standard public GitHub Actions Ubuntu runner. It contains
only build scripts and workflow configuration. It is not affiliated with or
endorsed by KiCad or PCBJam.

## First experiment

- Upstream: [`PCBJam/pcbjam`](https://github.com/PCBJam/pcbjam) at
  `ad61129194b6ab81250d13692797ca4657729373`.
- Source tree: `4e8b084c33af2204eb3065019175d87523647a3a`; recursive submodules
  are checked against the selected commit.
- Target: `kicad_editor`, containing schematic and PCB editing.
- Profile: upstream Release, two build jobs, 3D viewer disabled, separate
  post-link `wasm-opt` disabled. Generated CMake flags are recorded.
- Toolchain: Emscripten 6.0.6 from the checksum-pinned upstream SDK archive.
- Host: standard `ubuntu-22.04`, native build to avoid Docker image/source copies.
- Compilation trigger: manual only; one concurrent experiment, under GitHub's six-hour job limit.
- Dependencies still include OpenCASCADE where required by the upstream build graph.

This is an experiment with a smaller feature profile, not a measured guarantee
that 16 GB is sufficient. A successful build establishes compilation and an
inventory of emitted files. Browser boot, project editing, persistence, native
round-trip, collaboration, simulation, and 3D viewing have separate acceptance
work. This harness reports `e0_qualified: false` until that work exists.

## Run

Open **Actions → Editor WASM feasibility → Run workflow** on the default branch.
The workflow downloads public pinned source into a fresh `upstream/` folder,
installs the required compiler tools, builds dependencies, then the merged editor.
Progress and failure output remain in the Actions job log. Resource snapshots,
source pins, generated build flags, stage timings, and output hashes are recorded.

Completed dependencies and the compact output/evidence bundle use bounded
repository caches. The first experiment does not upload Actions artifacts or use
paid runners. It leaves the repository's standard cache size limit unchanged.
The exact result cache key appears in the job summary. Caches are temporary and
can be evicted; they are not a permanent release archive.

## No-3D compatibility patch

The unpatched build reached `wasm-ld` but failed because the no-3D viewer stub
omitted `EDA_3D_VIEWER_FRAME::config() const`. The tracked patch supplies the
same settings accessor as the full viewer. CI verifies the pristine upstream
pins before applying it, then records the patch SHA-256 and the applied diff.
The patch is a modification of PCBJam code and follows the upstream license.

## Automatic browser check

After a successful manual build on this repository's `main` branch,
**Editor browser runtime smoke** automatically restores that exact output cache.
It can also be started manually with the complete result cache key.

The check uses the compiled editor in Chromium and Firefox, serving the upstream
test harness locally. It opens a small PCB and a schematic, moves an identified
item through the native commit helpers, saves each file through the native writer,
then reopens the saved file in a fresh browser context and checks the position.
Screenshots, native files, browser errors and attempted network requests are
recorded. The actual About dialog is used to attempt a compiled-version observation.

Each browser and local server run inside a process network namespace with only
loopback, with HTTP/WebSocket request checks installed before navigation.
This verifies the editor test harness; it does not qualify the complete standalone
studio, cross-device collaboration, simulation, or desktop KiCad interchange.
The browser workflow saves bounded receipts in its own result cache.

### Optional native CLI round trip

Manually start **Editor browser runtime smoke**, supply the complete build result
cache key, and enable `native_roundtrip`. It is off by default. The hosted runner
verifies and extracts the official Linux KiCad 10.0.7 Lite AppImage. After the
browser tests, each saved file is copied, re-saved by `kicad-cli`, and reopened in
a fresh browser context inside the same loopback-only namespace. Each reopen
must resolve the edited UUID at its previously observed position.

The optional run covers five cases. It adds an embedded schematic symbol, a PCB
with a custom pad stack and project file, and a hierarchical schematic with its
child files to the two simple fixtures. The hierarchy check moves a root sheet
item and checks the root's child references. The child files are staged with
their original contents. The save operation tests selected items and references
from these cases. Project-wide preservation remains a separate check.

Receipts include fixture source hashes, the native CLI version, command outcomes,
input and output SHA-256 values, and fresh-context observations. The workflow logs
also report the editor build's GNU time maximum RSS and minimum sampled host
available memory when those data sources are present in the exact build cache.
The signed installer and extracted binaries stay on the disposable runner. The
bounded smoke cache preserves the receipts and native-written fixture copies.

The mandatory editor inventory is `kicad_editor.js`, `kicad_editor.wasm`, `wx.js`,
`wx-dom.js`, and `images.tar.gz`. Any emitted runtime sidecars are preserved.
The driver applies the same JS environment shim as the upstream Docker driver.
There is no full seven-tool build, production deployment, or product backend here.

## Source and licenses

The scripts authored in this repository use the MIT license. Downloaded PCBJam,
KiCad, wxWidgets and dependency source retain their own licenses; this harness
does not relicense any of them. In particular, PCBJam's editor is GPL-3.0.
The exact recursive source revisions and source URLs are included with the build
evidence. Any later distributed binary package must include the applicable notices
and provide its corresponding source and build instructions.

## References

- [Pinned upstream build driver](https://github.com/PCBJam/pcbjam/blob/ad61129194b6ab81250d13692797ca4657729373/docker/build.sh)
- [Pinned toolchain and dependency versions](https://github.com/PCBJam/pcbjam/blob/ad61129194b6ab81250d13692797ca4657729373/scripts/common/versions.sh)
- [GitHub-hosted runners](https://docs.github.com/en/actions/reference/runners/github-hosted-runners)
- [Actions limits](https://docs.github.com/en/actions/reference/limits)
- [Actions billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions)
