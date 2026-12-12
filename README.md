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
- Trigger: manual only; one concurrent experiment, under GitHub's six-hour job limit.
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
can be evicted; they are not a permanent release archive. A later workflow can
restore the exact result for browser qualification and export.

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
