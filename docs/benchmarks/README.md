# Reproduce the measurements

## Bundle sizes

The size tables on this page describe the previous kernel. They cannot
predict the download size of a build with shared program Workers.
Check the current build separately. After [setup](../development.md#set-up), run the following commands at the repository root.

```sh
bun run size
bun run size:gpu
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
| Network | First `runtime.network()`                          |     51,731 |
| Network | With DNS and name lookup                           |     63,307 |

The network rows were measured on 2026-12-22 at commit `cabb40108` of
[#2037](https://github.com/waffle-computer/kernel/pull/2037), which moved the network to TypeScript.
They count code that the runtime entry has already loaded. None of these figures measures a full
application, a program download, startup latency or memory use.

### Full Vite build

In the December 14 build of the previous kernel, Chromium downloaded **313,137 bytes (306 KiB) gzipped** to write and read one
file in the minimal filesystem app.
That includes `index.html` (401 bytes), the page entry and its 17 static imports
(109,092 bytes), and `fs-worker-*.js` (203,644 bytes). The app uses the default
in-memory filesystem and runs no guest programs.

Vite emitted 70 files. Compressing all of `dist/` gives 1,416,866 bytes, but
the browser requested only 20 files. These are the largest deferred services
and their individual files in the same build. Its `wafflify-*.wasm` still carried the code that
prepares programs, which pages no longer download, and it still had a separate
network file, now gone.

| File                        | When needed                                | Gzip bytes |
| --------------------------- | ------------------------------------------ | ---------: |
| `wafflify-*.wasm`           | Fork a prepared program for the first time |    428,312 |
| `preview1-worker-*.js`      | Run a WASI guest                           |    188,348 |
| `process-owner-worker-*.js` | Start the process service                  |     97,710 |
| `service-worker-*.js`       | Start the display service                  |     49,345 |
| `opfs-io-worker-*.js`       | Use OPFS storage                           |      7,537 |

To reproduce the transfer, build the filesystem case at the revision above
with the documented plugin and Vite 8.3.4 (`vite build --base ./`). Before
cleanup, serve the build with cross-origin isolation and gzip each response
with Bun 1.4.4's `node:zlib` `gzipSync` at level 9. Open `index.html` in a
fresh Chromium profile. Sum the compressed response bodies in the server log
through `documentedStartup` and verify that the page reads `hello from Waffle`.
This excludes HTTP headers. Compression settings, bundlers and app imports
can change the result. The Bun component builds above overlap and cannot
be added to this transfer.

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

| Engine      | Error                                           |
| ----------- | ----------------------------------------------- |
| Bun, WebKit | `RangeError`: Maximum call stack size exceeded. |
| Chromium    | `RangeError`: Maximum call stack size exceeded  |
| Firefox     | `InternalError`: too much recursion             |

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

A 150 MB program was also measured in real browsers on 2026-12-16, under the previous kernel. For
the TypeScript rewriter and for the tool in turn, a page installed the program into the filesystem,
launched it twice, then reloaded and launched it from the admitted store. The new kernel has no such
measurement yet.

| 151.6 MB program            | Chromium 159 | Firefox 159 |
| --------------------------- | ------------ | ----------- |
| Install into the filesystem | 0.2–0.4 s    | 0.3 s       |
| First launch, rewriter      | 2.0–2.2 s    | 4.0 s       |
| First launch, tool          | 5.9–6.2 s    | 5.3 s       |
| Launch after a reload       | 0.65–1.0 s   | 1.3–1.4 s   |
| Second launch in the page   | 0.05–0.2 s   | 0.09 s      |

The tool held 630 MiB for the 150 MB program in both browsers.
