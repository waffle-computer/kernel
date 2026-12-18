# Reproduce the measurements

## Bundle sizes

After [setup](../development.md#set-up), run the following commands at the repository root.

```sh
bun run size
bun run size:gpu
bun run size:network
```

Bun 1.4.4 produced these gzip byte counts on 2026-12-14 at
[7f02ca019](https://github.com/waffle-computer/kernel/commit/7f02ca0198bd6dc68ea3ab624a4de8b82f6f121f).
The scripts under `packages/waffle/tooling/` bundle browser entries separately.
Split builds count the chunks reachable along the measured import path.
Rows overlap. Adding them would count shared code more than once.

| Report  | Entry or load path                                 | Gzip bytes |
| ------- | -------------------------------------------------- | ---------: |
| Runtime | WASI core                                          |     34,511 |
| Runtime | VFS guest adapter                                  |     24,670 |
| Runtime | OPFS I/O worker                                    |      7,764 |
| Runtime | Filesystem kernel, single file                     |    209,465 |
| Runtime | Split kernel, OPFS page, first root or first guest |    196,781 |
| Runtime | Persistent filesystem, combined split build        |    273,369 |
| Runtime | Process implementation alone                       |    157,580 |
| Runtime | Runtime entry through first spawn                  |    261,879 |
| Runtime | Runtime entry through first thread spawn           |    266,220 |
| Runtime | Workspace entry before opening a volume            |     26,402 |
| Runtime | Preview service worker                             |      1,541 |
| GPU     | Display owner                                      |      9,086 |
| GPU     | Split display service before replay                |     12,467 |
| GPU     | Guest bridge                                       |      6,784 |
| GPU     | Single-file service including replay               |     50,294 |
| Network | Translated browser chunk                           |     39,314 |
| Network | ArrayBuffer loader                                 |        864 |
| Network | Standalone Wasm                                    |     27,634 |
| Network | Wasm loader                                        |        795 |

The standalone network module and the translated browser chunk are alternative
builds of the Rust code. None of these figures measures a full application,
a program download, startup latency or memory use.

### Full Vite build

Chromium downloaded **313,137 bytes (306 KiB) gzipped** to write and read one
file in the [minimal filesystem app](../../packages/waffle/tests/shared-memory-browser-bundle.test.ts).
That includes `index.html` (401 bytes), the page entry and its 17 static imports
(109,092 bytes), and `fs-worker-*.js` (203,644 bytes). The app uses the default
in-memory filesystem and runs no guest programs.

Vite emitted 70 files. Compressing all of `dist/` gives 1,416,866 bytes, but
the browser requested only 20 files. These are the largest deferred services
and their individual files in the same build.

| File                        | When needed                                                              | Gzip bytes |
| --------------------------- | ------------------------------------------------------------------------ | ---------: |
| `wafflify-*.wasm`           | Prepare an unprepared Wasm binary. Prepared packages skip this download. |    428,312 |
| `preview1-worker-*.js`      | Run a WASI guest                                                         |    188,348 |
| `process-owner-worker-*.js` | Start the process service                                                |     97,710 |
| `service-worker-*.js`       | Start the display service                                                |     49,345 |
| `network.buffer-*.js`       | Load the translated network stack                                        |     41,988 |
| `opfs-io-worker-*.js`       | Use OPFS storage                                                         |      7,537 |

To reproduce the transfer, build the filesystem case at the revision above
with the documented plugin and Vite 8.3.4 (`vite build --base ./`). Before
cleanup, serve the build with cross-origin isolation and gzip each response
with Bun 1.4.4's `node:zlib` `gzipSync` at level 9. Open `index.html` in a
fresh Chromium profile. Sum the compressed response bodies in the server log
through `documentedStartup` and verify that the page reads `hello from Waffle`.
This excludes HTTP headers. Compression settings, bundlers and app imports
can change the result. The Bun component builds above overlap and cannot
be added to this transfer.

## VFS benchmark

`bun run bench:vfs` measures the filesystem kernel alone. It bundles the real kernel Worker
(`browser/fs-worker.ts`), opens it through `SharedFilesystem` on OPFS, and runs a
stock preview1 guest (`tooling/vfs-guest.ts`) in a guest Worker over a real guest lane. Every
session uses a fresh browser profile on the scratch disk, so storage writes reach the real disk.

Each run executes six sessions, each in its own profile. `project` chains `install`,
`vite`, `scan` and `reopen`, which build on each other. `edit`, `hot`, `save` and `dispose` each
start on an empty volume. These isolated cells make up the headline and the comparison gate,
because nothing one workload leaves in OPFS can move another. The sixth session, `mixed`, runs
every workload but `dispose` back to back in one profile, the way a user session does, and is
reported separately from the headline. `--session dispose,save` runs only the sessions named.

| Workload  | What it does                                                                                                                                                      |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `install` | A vite-react `bun install` as bun-wasm performs it: 476 files and 46.5 MB extracted into a `/tmp` cache, copied into `node_modules`, then cleaned (93 MB written) |
| `vite`    | Dev-server startup over that tree: a resolver miss, a stat and a read for every file, then the pre-bundled dependency cache                                       |
| `scan`    | A recursive listing with a stat of every entry                                                                                                                    |
| `reopen`  | Dispose the kernel, start a new one on the same workspace, and read the lockfile and every package manifest                                                       |
| `edit`    | 32 scattered 4 KiB writes to a 64 MiB file the reopened kernel has never read, then fsync                                                                         |
| `hot`     | 2,000 stats and 1 KiB reads and 1,000 appends on files the kernel holds                                                                                           |
| `save`    | 40 editor saves: write a 16 KiB temporary file, fsync it, rename it over the target, fsync the directory                                                          |
| `dispose` | Write a 64 MiB file and make it durable, so the I/O Worker holds a handle on every extent, then dispose the kernel                                                |

Times are the guest's view of each workload, except `reopen`, which the page times from kernel
start, and `dispose`, which the page times until `dispose()` settles. `settle` is the time a following whole-runtime sync takes to make the workload durable, and
`+settle` is the median of workload plus settle, so a commit that moves across the workload's end
stays visible. Neither is part of the headline. `save` also reports its write, fsync, rename and
directory-sync phases. The headline is the geometric mean of the isolated OPFS workload medians.
An interrupted run (SIGINT, SIGTERM, SIGHUP or the run deadline) closes its browser and removes
its profile and scratch directory before it exits.

Compare two revisions in one session with `--base <checkout>`: the bench builds the kernel Worker
and its page and guest code from each checkout, alternates their order run by run, checks that both
made the same preview1 calls and moved the same bytes, and reports each workload's median of paired ratios, their range and
their geometric mean. Options: `--runs`, `--warmup`, `--backend`, `--session`, `--browser`, `--port` and `--json`.

## Filesystem watches

`bun run bench:watch` creates folders one at a time on an in-memory volume while watches are open,
and records the wall and CPU time spent in the creates alone. It asserts no times. `--runs` sets the
number of rounds; each round runs every case once. Each watch opens its folder by path, as the page's
watches do.

A change visits the watches on its own folder and file, and every recursive watch on the volume. It
also checks the open folders whose path it could have changed, and each newly opened folder once.
So the cost of a create does not grow with watches on other folders, and grows with the number of
recursive ones. Bun 1.4.4 on x86-64 Linux, 9 rounds on a shared machine:

| Case                                 | Median | Range        | CPU median |
| ------------------------------------ | ------ | ------------ | ---------- |
| 750 folders, no watch                | 7.5 ms | 5.8–8.3 ms   | 8.6 ms     |
| 750 folders, each watched            | 11 ms  | 8.1–17 ms    | 15 ms      |
| 1,500 folders, no watch              | 15 ms  | 14–21 ms     | 21 ms      |
| 1,500 folders, each watched          | 34 ms  | 21–45 ms     | 42 ms      |
| 3,000 folders, no watch              | 33 ms  | 27–39 ms     | 41 ms      |
| 3,000 folders, each watched          | 61 ms  | 43–79 ms     | 88 ms      |
| 1,500 folders, one watch             | 21 ms  | 16–27 ms     | 23 ms      |
| 1,500 folders, one recursive watch   | 20 ms  | 17–25 ms     | 22 ms      |
| 1,500 folders, 300 recursive watches | 498 ms | 417–625 ms   | 510 ms     |
| 1,500 folders, each recursive        | 992 ms | 788–1,138 ms | 1,011 ms   |

## Guest stack

How deep a guest that does nothing but call itself gets in a Worker, over the frame shapes the probe
tried:

| Engine       | Calls before the overflow |
| ------------ | ------------------------- |
| Bun 1.4.4    | 8,000–16,500              |
| Chromium 159 | 9,070                     |
| Firefox 159  | 16,000–91,000             |
| WebKit 27.2  | 10,000–11,000             |

The engine's compiler tier matters as much as the guest. A trivial function in a Bun Worker reached
63,467 calls with the JIT and 25,175 in the interpreter. libpng's `pngvalid --size
--progressive-read` frees about 15,000 images by recursion when it exits. It passes in a Bun
Worker's default 4 MB, and this is what it did with less, one run for each cell:

| JavaScriptCore tiers           | 3.0, 2.5, 2.0 and 1.5 MB |
| ------------------------------ | ------------------------ |
| Default                        | overflows at every size  |
| Interpreter only               | overflows at every size  |
| Baseline compiler only         | overflows at every size  |
| Optimising compiler from early | passes at every size     |

A Wasm `catch_all` around the overflow caught it in none of the four engines, whether the last call
was to Wasm or to a JavaScript import. It caught an ordinary JavaScript error in all four. Firefox
also let it catch an overflow that a JavaScript `catch` or `finally` had handled and passed on:

| Engine        | Error                                            |
| ------------- | ------------------------------------------------ |
| Bun, WebKit   | `RangeError`: Maximum call stack size exceeded.  |
| Chromium      | `RangeError`: Maximum call stack size exceeded   |
| Firefox       | `InternalError`: too much recursion              |

## Large modules

`bun run bench:large-module` grows real modules to the sizes of large desktop programs and
records what preparing and compiling them costs. It records peaks and times and asserts none.
Pass absolute paths, because the script runs in `packages/waffle`. Append `:supervised-thread`
to a path to prepare it with that profile.

```sh
bun run bench:large-module /abs/demo.wasm:supervised-thread /abs/jsc.wasm \
  --sizes 50,100,150 --cli /abs/target/release/wafflify --json /abs/report.json
```

`tests/fixtures/scaled-wasm.ts` grows a module by appending copies of its own function bodies
and declaring them in one element segment, so the result has the code shape of the original.
For each size the bench records the in-browser tool's time, its peak memory, the charge it makes
to the page's budget, and the JavaScript engine's compile time for the output. With `--cli` it
also records the native CLI's time and peak resident size. On Linux it reads that peak through
`python3`, because a child process inherits its parent's peak.

Bun 1.4.4 on x86-64 Linux, scaled from a threaded Wink desktop demo (18.7 MB), JavaScriptCore
(37.5 MB) and `bun.in.wasm` (12.8 MB), the last of which imports `wafflify.suspend` and runs
the fork transform:

| Module        | Input   | Tool time | Tool peak | Peak per input byte | Charged  | Compile | CLI time | CLI peak |
| ------------- | ------- | --------- | --------- | ------------------- | -------- | ------- | -------- | -------- |
| Wink          | 96 MiB  | 2.6 s     | 348 MiB   | 3.62                | 424 MiB  | 0.23 s  | 1.9 s    | 309 MiB  |
| Wink          | 144 MiB | 5.3 s     | 538 MiB   | 3.73                | 629 MiB  | 0.59 s  | 2.9 s    | 462 MiB  |
| JSC           | 96 MiB  | 2.2 s     | 312 MiB   | 3.26                | 423 MiB  | 0.14 s  | 1.3 s    | 299 MiB  |
| JSC           | 144 MiB | 5.5 s     | 485 MiB   | 3.38                | 627 MiB  | 0.61 s  | 4.0 s    | 439 MiB  |
| `bun.in.wasm` | 48 MiB  | 21 s      | 1026 MiB  | 21.42               | 1166 MiB | 0.73 s  | 21 s     | 785 MiB  |
| `bun.in.wasm` | 144 MiB | 37 s      | 3131 MiB  | 21.77               | 3468 MiB | 2.0 s   | 38 s     | 2442 MiB |

These times come from one run on a shared machine and moved by up to half between runs. The
peaks did not move.

`tests/large-module-browser-runner.ts` runs a 150 MB program in a real browser. For the
TypeScript rewriter and for the tool in turn, it installs the program into the filesystem,
launches it twice, then reloads the page and launches it from the admitted store. CI runs it
on Chromium. In `packages/waffle`, run
`bun tests/large-module-browser-runner.ts chromium firefox --rounds 3`, and set
`LARGE_MODULE_REPORT` to a path to keep the stage timings as JSON.

| 151.6 MB program            | Chromium 159 | Firefox 159 |
| --------------------------- | ------------ | ----------- |
| Install into the filesystem | 0.2–0.4 s    | 0.3 s       |
| First launch, rewriter      | 2.0–2.2 s    | 4.0 s       |
| First launch, tool          | 5.9–6.2 s    | 5.3 s       |
| Launch after a reload       | 0.65–1.0 s   | 1.3–1.4 s   |
| Second launch in the page   | 0.05–0.2 s   | 0.09 s      |

The tool held 630 MiB for the 150 MB program in both browsers.
