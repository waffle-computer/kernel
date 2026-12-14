# Reproduce the measurements

## Bundle sizes

After [setup](../development.md#set-up), run the following commands at the repository root.

```sh
bun run size
bun run size:gpu
bun run size:network
```

Bun 1.4.4 produced these gzip byte counts on 2026-12-14 at
[1b6e7970d](https://github.com/waffle-computer/kernel/commit/1b6e7970dca136f00bb14b9014547d52762d479a).
The scripts under `packages/waffle/tooling/` bundle browser entries separately.
Split builds count the chunks reachable along the measured import path.
Rows overlap. Adding them would count shared code more than once.

| Report | Entry or load path | Gzip bytes |
| --- | --- | ---: |
| Runtime | WASI core | 34,511 |
| Runtime | VFS guest adapter | 24,670 |
| Runtime | OPFS I/O worker | 7,764 |
| Runtime | Filesystem kernel, single file | 209,465 |
| Runtime | Split kernel, OPFS page, first root or first guest | 196,781 |
| Runtime | Persistent filesystem, combined split build | 273,369 |
| Runtime | Process implementation alone | 157,580 |
| Runtime | Runtime entry through first spawn | 261,948 |
| Runtime | Runtime entry through first thread spawn | 266,289 |
| Runtime | Workspace entry before opening a volume | 26,402 |
| Runtime | Preview service worker | 1,541 |
| GPU | Display owner | 9,086 |
| GPU | Split display service before replay | 12,467 |
| GPU | Guest bridge | 6,784 |
| GPU | Single-file service including replay | 50,294 |
| Network | Translated browser chunk | 39,314 |
| Network | ArrayBuffer loader | 864 |
| Network | Standalone Wasm | 27,634 |
| Network | Wasm loader | 795 |

The standalone network module and the translated browser chunk are alternative
builds of the Rust code. None of these figures measures a full application,
a program download, startup latency or memory use.

### Full Vite build

The landing page also reports the complete output of the
[filesystem app](../../packages/waffle/tests/shared-memory-browser-bundle.test.ts).
Use the filesystem case with the default runtime, the documented plugin and
Vite 8.3.4. Run `vite build --base ./` as in the test. Before cleanup, gzip
each file under `dist/` separately at level 9 and sum the byte counts.
At the same revision, the result was 1,416,966 bytes. It includes all emitted workers and lazy
chunks, even those the app never requests. The app writes and reads one
file and includes no guest programs.

## VFS benchmark

`bun run bench:vfs` measures the filesystem kernel alone. It bundles the real kernel Worker
(`browser/fs-worker.ts`), opens it through `SharedFilesystem` on OPFS, and runs a
stock preview1 guest (`tooling/vfs-guest.ts`) in a guest Worker over a real guest lane. Every
session uses a fresh browser profile on the scratch disk, so storage writes reach the real disk.

Each run executes five sessions, each in its own profile. `project` chains `install`,
`vite`, `scan` and `reopen`, which build on each other. `edit`, `hot` and `save` each start on an
empty volume. These isolated cells make up the headline and the comparison gate, because nothing
one workload leaves in OPFS can move another. The fifth session, `mixed`, runs every workload back
to back in one profile, the way a user session does, and is reported separately from the headline.

| Workload  | What it does                                                                                                                                                      |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `install` | A vite-react `bun install` as bun-wasm performs it: 476 files and 46.5 MB extracted into a `/tmp` cache, copied into `node_modules`, then cleaned (93 MB written) |
| `vite`    | Dev-server startup over that tree: a resolver miss, a stat and a read for every file, then the pre-bundled dependency cache                                       |
| `scan`    | A recursive listing with a stat of every entry                                                                                                                    |
| `reopen`  | Dispose the kernel, start a new one on the same workspace, and read the lockfile and every package manifest                                                       |
| `edit`    | 32 scattered 4 KiB writes to a 64 MiB file the reopened kernel has never read, then fsync                                                                         |
| `hot`     | 2,000 stats and 1 KiB reads and 1,000 appends on files the kernel holds                                                                                           |
| `save`    | 40 editor saves: write a 16 KiB temporary file, fsync it, rename it over the target, fsync the directory                                                          |

Times are the guest's view of each workload, except `reopen`, which the page times from kernel
start. `settle` is the time a following whole-runtime sync takes to make the workload durable, and
`+settle` is the median of workload plus settle, so a commit that moves across the workload's end
stays visible. Neither is part of the headline. `save` also reports its write, fsync, rename and
directory-sync phases. The headline is the geometric mean of the isolated OPFS workload medians.
An interrupted run (SIGINT, SIGTERM, SIGHUP or the run deadline) closes its browser and removes
its profile and scratch directory before it exits.

Compare two revisions in one session with `--base <checkout>`: the bench builds the kernel Worker
and its page and guest code from each checkout, alternates their order run by run, checks that both
made the same preview1 calls and moved the same bytes, and reports each workload's median of paired ratios, their range and
their geometric mean. Options: `--runs`, `--warmup`, `--backend`, `--browser`, `--port` and `--json`.
