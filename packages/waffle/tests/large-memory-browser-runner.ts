// Builds tests/fixtures/large-memory.c for wasm32-wasip1-threads with 1 GiB of initial memory and
// a 3.75 GiB maximum, then runs it in real browsers (Chromium by default). Needs WASI_SDK_PATH
// and PROCESS_SCRATCH_ROOT.
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import {
  verifyWasiGuest,
  WASI_THREADS_TARGET,
  wasiBuildConfiguration,
} from "../../../tools/program-build-tools.ts"
import { cThreadCompilerEnvironment } from "../scripts/build-c-thread-fixture.ts"
import { developmentSysroot, pinnedFixtureSysroot } from "../scripts/fixture-sysroot.ts"
import { startOwned } from "../scripts/owned-command.ts"
import { PAGE_BYTES } from "../memory/reservations.js"
import { SHARED_MEMORY_MAX_PAGES } from "../memory/shared-memory-limits.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { runIsolatedPages } from "./isolated-page-runner.js"
import { LARGE_MEMORY_OK, type LargeMemoryReport } from "./large-memory-browser.js"

const packageRoot = resolve(import.meta.dir, "..")
const repoRoot = resolve(packageRoot, "../..")
const sourceFile = join(packageRoot, "tests/fixtures/large-memory.c")
const INITIAL_MEMORY_BYTES = 1024 ** 3
const LARGE_ROUTE = "/large-memory.wasm"
const SMALL_ROUTE = "/small.wasm"

async function buildLargeMemoryGuest(directory: string): Promise<Uint8Array<ArrayBuffer>> {
  const signal = AbortSignal.timeout(300_000)
  const { path: sysroot } =
    developmentSysroot(WASI_THREADS_TARGET) ??
    (await pinnedFixtureSysroot(WASI_THREADS_TARGET, signal))
  const config = wasiBuildConfiguration({
    root: repoRoot,
    waffle: packageRoot,
    target: WASI_THREADS_TARGET,
    sysroot,
  })
  const output = join(directory, "large-memory.wasm")
  const command = [
    config.linker,
    `--target=${WASI_THREADS_TARGET}`,
    `--sysroot=${sysroot}`,
    "-O2",
    "-pthread",
    "-Wall",
    "-Wextra",
    "-Werror",
    "--no-wasm-opt",
    "-Wl,--import-memory",
    "-Wl,--shared-memory",
    `-Wl,--export=__wasi_thread_spawn,--export=wasi_thread_start`,
    `-Wl,--initial-memory=${INITIAL_MEMORY_BYTES}`,
    `-Wl,--max-memory=${SHARED_MEMORY_MAX_PAGES * PAGE_BYTES}`,
    sourceFile,
    config.processObject,
    "-o",
    output,
  ]
  const built = await startOwned(command, {
    cwd: packageRoot,
    env: cThreadCompilerEnvironment(process.env),
    output: "pipe",
    signal,
    timeoutMs: 120_000,
  }).result
  if (built.stopped || built.exitCode !== 0)
    throw new Error(`Failed to compile large-memory.c:\n${built.stderr}`)
  // The build verifier applies the runtime's admission rule: this maximum is kept.
  verifyWasiGuest(output, {
    sdk: config.sdk,
    target: WASI_THREADS_TARGET,
    threadMaximumPages: SHARED_MEMORY_MAX_PAGES,
  })
  return new Uint8Array(readFileSync(output))
}

function checkReport(engine: string, report: LargeMemoryReport): void {
  const { admitted, refused, afterRefusal } = report
  assert.deepEqual(
    { exit: admitted.exit, stdout: admitted.stdout, stderr: admitted.stderr },
    { exit: { kind: "exited", code: 0, status: 0 }, stdout: LARGE_MEMORY_OK, stderr: "" },
    `${engine}: large-memory guest`,
  )
  assert.equal(admitted.actualMaximumPages, SHARED_MEMORY_MAX_PAGES, `${engine}: admitted maximum`)
  assert.deepEqual(
    refused.exit,
    { kind: "start-failed", code: 12, error: "ENOMEM", status: null },
    `${engine}: low-memory refusal`,
  )
  assert.equal(refused.sharedGuests, 0, `${engine}: refusal left shared guest memory`)
  assert.deepEqual(afterRefusal.exit, { kind: "exited", code: 0, status: 0 }, `${engine}: after`)
}

const scratchRoot = process.env.PROCESS_SCRATCH_ROOT
if (!scratchRoot) throw new Error("set PROCESS_SCRATCH_ROOT")
const scratch = mkdtempSync(join(scratchRoot, "large-memory-"))
try {
  const large = await buildLargeMemoryGuest(scratch)
  const small = await compileWat(
    "small.wat",
    `(module
      (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
      (memory (export "memory") 1)
      (func (export "_start") (call $exit (i32.const 0))))`,
  )
  const routes = new Map([
    [LARGE_ROUTE, large],
    [SMALL_ROUTE, small],
  ])
  const requested = process.argv.length > 2 ? process.argv.slice(2) : ["chromium"]
  await runIsolatedPages({
    label: "large-memory-browser",
    scratchRoot,
    port: 0,
    names: requested,
    sources: {
      "/fs-worker.js": "../browser/fs-worker.ts",
      "/notification-worker.js": "../browser/notification-worker.ts",
      "/preview1-worker.js": "../browser/preview1-worker.ts",
      "/process-owner-worker.js": "../browser/process-owner-worker.ts",
      "/large-memory.js": "large-memory-browser.ts",
    },
    route(pathname, headers) {
      const payload = routes.get(pathname)
      if (!payload) return undefined
      return new Response(payload, { headers: { ...headers, "content-type": "application/wasm" } })
    },
    async evaluate(page, context) {
      const report = await page.evaluate(
        async ([largeRoute, smallRoute]) => {
          const modUrl = "/large-memory.js"
          const suite: typeof import("./large-memory-browser.js") = await import(modUrl)
          const fetchBytes = async (url: string) =>
            new Uint8Array(await (await fetch(url)).arrayBuffer())
          return suite.runLargeMemoryBrowser(
            await fetchBytes(largeRoute),
            await fetchBytes(smallRoute),
          )
        },
        [LARGE_ROUTE, SMALL_ROUTE] as const,
      )
      console.log(JSON.stringify({ engine: context.engine, ...report }))
      checkReport(context.engine, report)
      return { engine: context.engine, passed: true }
    },
  })
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
