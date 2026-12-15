import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { WASI_THREADS_TARGET, wasiBuildConfiguration } from "../../../tools/program-build-tools.ts"
import { cThreadCompilerEnvironment } from "../scripts/build-c-thread-fixture.ts"
import { developmentSysroot, pinnedFixtureSysroot } from "../scripts/fixture-sysroot.ts"
import { startOwned } from "../scripts/owned-command.ts"
import { browserBundle } from "../testing/browser-runner-lifecycle.js"
import { navigateTestPage } from "../testing/browser-navigation.js"
import { GpuQualificationLifecycle, qualificationEngine } from "./gpu-browser-qualification.js"
import { runtimeHostEntries } from "./runtime-host-entries.js"
import { guestModule } from "./threads-guest-module.js"
import { createRuntime } from "../runtime.js"
import * as gpu from "../browser/gpu/service.js"
import {
  createInProcessDisplayWorker,
  mockDomEnvironment,
} from "./fixtures/display/mock-display.js"
import { RecordingTarget } from "./fixtures/gpu/core-fixture.js"

const packageRoot = resolve(import.meta.dir, "..")
const repoRoot = resolve(packageRoot, "../..")
const sourceFile = join(packageRoot, "tests/fixtures/gpu/threaded-gpu.c")

interface CompiledArtifacts {
  readonly wasm32: Uint8Array<ArrayBuffer>
  readonly wasm64: Uint8Array<ArrayBuffer>
  readonly nonGpuWasm: Uint8Array<ArrayBuffer>
}

async function compileFixture(
  directory: string,
  maxBytes: number,
  outName: string,
  signal: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  const { path: sysroot } =
    developmentSysroot(WASI_THREADS_TARGET) ??
    (await pinnedFixtureSysroot(WASI_THREADS_TARGET, signal))
  const config = wasiBuildConfiguration({
    root: repoRoot,
    waffle: packageRoot,
    target: WASI_THREADS_TARGET,
    sysroot,
  })
  const output = join(directory, outName)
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
    `-Wl,--max-memory=${maxBytes}`,
    sourceFile,
    config.processObject,
    "-o",
    output,
  ]
  const res = await startOwned(command, {
    cwd: packageRoot,
    env: cThreadCompilerEnvironment(process.env),
    output: "pipe",
    signal,
    timeoutMs: 120_000,
  }).result
  if (res.stopped || res.exitCode !== 0) {
    throw new Error(`Failed to compile threaded-gpu.c (${outName}):\n${res.stderr}`)
  }
  return new Uint8Array(readFileSync(output))
}

async function buildArtifacts(directory: string, signal: AbortSignal): Promise<CompiledArtifacts> {
  const wasm32 = await compileFixture(directory, 32 * 1024 * 1024, "threaded-gpu-32.wasm", signal)
  const wasm64 = await compileFixture(directory, 64 * 1024 * 1024, "threaded-gpu-64.wasm", signal)
  const nonGpuWasm = guestModule({
    imports: [{ module: "wasi", name: "thread-spawn", params: [0x7f] }],
    initial: [0x41, 0x01, 0x10, 0x00, 0x1a],
  })
  return { wasm32, wasm64, nonGpuWasm }
}

async function runCompiledInBun(artifacts: CompiledArtifacts): Promise<void> {
  const cleanups: (() => unknown)[] = []
  mockDomEnvironment(cleanups)
  const target = new RecordingTarget()
  target.device.createBuffer = () => ({ destroy: () => {} })
  target.queue.writeBuffer = () => {}
  const worker = createInProcessDisplayWorker({ root: target.root, loadGpu: async () => gpu })
  const runtime = createRuntime({
    workers: {
      fs: new URL("../browser/fs-worker.ts", import.meta.url),
      processOwner: new URL("../browser/process-owner-worker.ts", import.meta.url),
      preview1: new URL("../browser/preview1-worker.ts", import.meta.url),
      display: () => worker.worker,
    },
    filesystem: { storage: "memory" },
  })
  cleanups.push(() => runtime.dispose())
  try {
    await runtime.filesystem.mkdirp("/bin")
    await runtime.filesystem.writeFile("/bin/tg32", artifacts.wasm32, { mode: 0o755 })
    await runtime.filesystem.writeFile("/bin/tg64", artifacts.wasm64, { mode: 0o755 })
    const display = await runtime.display()
    const session = display.createGraphicsSession(() => {})
    for (const mode of [
      "sibling-after-main-open",
      "sibling-opens-and-returns",
      "simultaneous-open",
      "cross-thread-handoff",
      "reader-exclusion",
    ]) {
      const outcome = await runtime.spawn("/bin/tg32", [mode], { graphics: session }).result
      const stdout = new TextDecoder().decode(outcome.stdout.bytes).trim()
      const stderr = new TextDecoder().decode(outcome.stderr.bytes).trim()
      assert.equal(outcome.exit?.kind, "exited", `Bun ${mode}: ${stderr}`)
      assert.equal(outcome.exit?.code, 0, `Bun ${mode}: ${stdout} ${stderr}`)
      assert.equal(stdout, `THREADED_GPU_OK mode=${mode}`)
    }
    const growth = await runtime.spawn("/bin/tg64", ["memory-growth"], { graphics: session }).result
    assert.equal(growth.exit?.code, 0, new TextDecoder().decode(growth.stderr.bytes))
    assert.equal(
      new TextDecoder().decode(growth.stdout.bytes).trim(),
      "THREADED_GPU_OK mode=memory-growth",
    )
    assert.equal(worker.service()!.snapshot().connections, 0)
  } finally {
    while (cleanups.length) await cleanups.pop()!()
  }
}

async function threadedBrowserRoutes(
  artifacts: CompiledArtifacts,
): Promise<Record<string, string | Blob>> {
  const pageHtml = `<!doctype html><meta charset="utf-8"><title>Threaded GPU</title>`
  const routes: Record<string, string | Blob> = {
    "/": pageHtml,
    "/threaded-gpu-32.wasm": new Blob([artifacts.wasm32], { type: "application/wasm" }),
    "/threaded-gpu-64.wasm": new Blob([artifacts.wasm64], { type: "application/wasm" }),
    "/threaded-non-gpu.wasm": new Blob([artifacts.nonGpuWasm], { type: "application/wasm" }),
    "/gpu-threaded-browser.js": await browserBundle(
      fileURLToPath(new URL("./gpu-threaded-browser.ts", import.meta.url)),
    ),
    [`/${runtimeHostEntries.fs}`]: await browserBundle(
      fileURLToPath(new URL("../browser/fs-worker.ts", import.meta.url)),
    ),
    [`/${runtimeHostEntries.processOwner}`]: await browserBundle(
      fileURLToPath(new URL("../browser/process-owner-worker.ts", import.meta.url)),
    ),
    [`/${runtimeHostEntries.preview1}`]: await browserBundle(
      fileURLToPath(new URL("../browser/preview1-worker.ts", import.meta.url)),
    ),
    [`/${runtimeHostEntries.notification}`]: await browserBundle(
      fileURLToPath(new URL("../browser/notification-worker.ts", import.meta.url)),
    ),
    "/display/service-worker.ts": await browserBundle(
      fileURLToPath(new URL("../browser/display/service-worker.ts", import.meta.url)),
    ),
  }
  return routes
}

async function runCompiledInChromium(artifacts: CompiledArtifacts): Promise<void> {
  const runner = new GpuQualificationLifecycle(300_000)
  try {
    await runner.init(process.env.GPU_SCRATCH_ROOT)
    const url = runner.serve(await threadedBrowserRoutes(artifacts))
    const browser = await runner.launch(qualificationEngine("chromium"))
    const context = await browser.newContext()
    const page = await context.newPage()
    try {
      await navigateTestPage(page, url)
      const report = await page.evaluate(async () => {
        const modPath = "/gpu-threaded-browser.js"
        const mod: typeof import("./gpu-threaded-browser.js") = await import(modPath)
        return mod.runThreadedGpuBrowserSuite()
      })
      assert.equal(report.lazyNonGpu.code, 0, "lazy non-GPU exit")
      assert.equal(report.lazyNonGpu.gpuServiceFetched, false, "lazy non-GPU fetched gpu/service")
      assert.equal(report.lazyNonGpu.gpuArenas, 0, "lazy non-GPU allocated GPU arenas")
      for (const [mode, result] of Object.entries(report.results)) {
        assert.equal(result.code, 0, `Chromium ${mode} exit`)
        assert.equal(result.stdout, `THREADED_GPU_OK mode=${mode}`)
      }
      assert.equal(report.growth.code, 0, "Chromium memory-growth exit")
      assert.equal(report.growth.stdout, "THREADED_GPU_OK mode=memory-growth")
      assert.equal(report.growth.actualMaximumPages, 1024, "Chromium 64 MiB admission")
      assert.equal(report.pauseSignaled.kind, "signaled", "Chromium abrupt stop")
      assert.equal(report.debtBytes, 0, "Chromium zero debt")
      console.log(JSON.stringify({ stage: "chromium-threaded-gpu-pass", ...report }))
    } finally {
      await context.close()
      await runner.closeBrowser(browser)
    }
  } finally {
    await runner.close()
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const repeatArg = args.find((arg) => arg.startsWith("--repeat="))
  const repeats = repeatArg ? Number(repeatArg.split("=")[1]) : 1
  if (!Number.isInteger(repeats) || repeats < 1) throw new Error("Invalid --repeat value")
  const scratchRoot = process.env.GPU_SCRATCH_ROOT ?? tmpdir()
  const scratch = mkdtempSync(join(scratchRoot, "threaded-gpu-"))
  const controller = new AbortController()
  const abort = () => controller.abort()
  process.on("SIGINT", abort)
  process.on("SIGTERM", abort)
  try {
    const artifacts = await buildArtifacts(scratch, controller.signal)
    for (let run = 1; run <= repeats; run++) {
      await runCompiledInBun(artifacts)
      await runCompiledInChromium(artifacts)
      console.log(JSON.stringify({ stage: "threaded-gpu-iteration-complete", run, repeats }))
    }
  } finally {
    process.off("SIGINT", abort)
    process.off("SIGTERM", abort)
    rmSync(scratch, { recursive: true, force: true })
  }
}
