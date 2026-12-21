import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import type { Page } from "playwright"
import { bounded } from "../testing/page-runner/driver.js"
import { assetName, CONTINUATION_MANIFEST } from "./continuation-fork-assets.js"
import { continuationCases } from "./continuation-fork-matrix.js"
import { runtimeHostRoutes } from "./runtime-host-sources.js"
import { engines, type IsolatedPageContext, runIsolatedPages } from "./isolated-page-runner.js"
import type { LibcFixturePhaseState, LibcFixtureReport } from "./libc-fixture-browser.js"

// Generous per-case hang guard: twice the 60 s guest deadlineMs, well under the 600 s runner cap.
const CASE_HANG_CAP_MS = 120_000
const PHASE_PROBE_MS = 2_000
const MAX_PAGE_ERRORS = 20

type PhaseProbeResult =
  | LibcFixturePhaseState
  | (LibcFixturePhaseState & { readonly snapshotNote: string })
  | string

function formatProbeError(prefix: string, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return `${prefix}: ${message}`
}

async function boundedProbe<T>(
  work: Promise<T>,
  onTimeout: T,
  onError: (error: unknown) => T,
): Promise<T> {
  void work.catch(() => {})
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const timedOut = new Promise<T>((resolveTimeout) => {
      timer = setTimeout(() => resolveTimeout(onTimeout), PHASE_PROBE_MS)
    })
    return await Promise.race([work, timedOut])
  } catch (error) {
    return onError(error)
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function readPagePhase(page: Page): Promise<PhaseProbeResult> {
  const base = await boundedProbe<LibcFixturePhaseState | null | string>(
    page.evaluate(
      () => (globalThis as { __waffleLibcPhase?: LibcFixturePhaseState }).__waffleLibcPhase ?? null,
    ),
    "page-unresponsive",
    (error) => formatProbeError("page-probe-failed", error),
  )
  if (typeof base === "string") return base
  if (base === null) return "no-phase-recorded"
  const snapshot = await boundedProbe<LibcFixturePhaseState | null | string>(
    page.evaluate(async () => {
      const host = globalThis as {
        __waffleLibcSnapshot?: () => Promise<LibcFixturePhaseState | null>
      }
      return host.__waffleLibcSnapshot ? await host.__waffleLibcSnapshot() : null
    }),
    "snapshot-unresponsive",
    (error) => formatProbeError("snapshot-probe-failed", error),
  )
  if (typeof snapshot === "string") return { ...base, snapshotNote: snapshot }
  return snapshot ?? base
}

function assertCaseReport(
  engine: string | undefined,
  entry: BrowserCase,
  report: LibcFixtureReport,
): void {
  if (entry.expectFailure) {
    const failed = report.exit?.kind === "exited" && report.exit.code === 1
    const uncaughtWasmException = /WebAssembly\.Exception|wasm exception/i.test(report.stderr)
    if (!failed || !uncaughtWasmException || report.stdout !== "wrapper-child-before-exit\n") {
      throw new Error(
        `${engine}: ${entry.file} wrapper control did not trap on escaped fork frame\nexit: ${JSON.stringify(report.exit)}\nstdout:\n${report.stdout}\nstderr:\n${report.stderr}`,
      )
    }
    return
  }
  const exited = report.exit?.kind === "exited" && report.exit.code === 0
  if (!exited || report.stdout !== entry.expected || report.stderr !== "") {
    throw new Error(
      `${engine}: ${entry.file} failed\nstdout:\n${report.stdout}\nstderr:\n${report.stderr}`,
    )
  }
}

async function evaluateCaseWithDiagnostics(
  page: Page,
  engine: string | undefined,
  entry: BrowserCase,
  pageErrors: readonly string[],
): Promise<LibcFixtureReport> {
  const work = page.evaluate(
    async ({ file, args, noStart, badWasm }) => {
      const host = globalThis as {
        __waffleLibcPhase?: LibcFixturePhaseState
        __waffleLibcSnapshot?: () => Promise<LibcFixturePhaseState | null>
      }
      host.__waffleLibcSnapshot = undefined
      host.__waffleLibcPhase = { name: file, phase: "import", updatedAt: Date.now() }
      const path = "/tests.js"
      const module: typeof import("./libc-fixture-browser.js") = await import(path)
      host.__waffleLibcPhase = { name: file, phase: "fetch", updatedAt: Date.now() }
      const source = new Uint8Array(await (await fetch(`/${file}`)).arrayBuffer())
      const extra: Record<string, Uint8Array> =
        args[0] === "--enoexec-targets"
          ? {
              "/bin/no-start": new Uint8Array(noStart),
              "/no-start": source,
              "/bin/bad-wasm": new Uint8Array(badWasm),
              "/rel-dir/rel-cmd": source,
            }
          : {}
      return module.runLibcFixture(file, source, args, extra)
    },
    {
      file: entry.file,
      args: entry.args,
      noStart: noStartWasmBytes,
      badWasm: badWasmBytes,
    },
  )
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<"timeout">((resolveTimeout) => {
    timer = setTimeout(() => resolveTimeout("timeout"), CASE_HANG_CAP_MS)
  })
  try {
    const outcome = await Promise.race([work, timedOut])
    if (outcome !== "timeout") return outcome
    void work.catch(() => {})
    const phase = await readPagePhase(page)
    throw new Error(
      `${engine}: ${entry.file} hung past ${CASE_HANG_CAP_MS} ms (phase=${JSON.stringify(phase)}, pageErrors=${JSON.stringify(pageErrors)})`,
    )
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

const directory = process.env.WAFFLE_LIBC_FIXTURES
if (!directory) throw new Error("set WAFFLE_LIBC_FIXTURES to the built libc fixture directory")

const s2qExpected = readFileSync(
  resolve(import.meta.dirname, "fixtures/libc-fork-s2q.expected"),
  "utf8",
)
const startCommandExpected = readFileSync(
  resolve(import.meta.dirname, "fixtures/libc-fork-start-command.expected"),
  "utf8",
)

interface BrowserCase {
  readonly file: string
  readonly args: readonly string[]
  readonly expected?: string
  readonly expectFailure?: boolean
}

// Minimal valid Wasm module with exported memory but no _start export (precommit ENOEXEC).
const noStartWasmBytes = [
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x05, 0x03, 0x01, 0x00, 0x01, 0x07, 0x0a, 0x01,
  0x06, 0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x02, 0x00,
]
const badWasmBytes = [0x00, 0x61, 0x73, 0x6d, 0xff, 0xff, 0xff, 0xff]

const cases: readonly BrowserCase[] = [
  { file: "libc-fork-s2q-O0.wasm", args: [], expected: s2qExpected },
  { file: "libc-fork-s2q-O2.wasm", args: [], expected: s2qExpected },
  { file: "libc-fork-s2q-Oz-lto.wasm", args: [], expected: s2qExpected },
  { file: "libc-fork-s2q-O0-opt.wasm", args: [], expected: s2qExpected },
  { file: "libc-fork-s2q-O2-opt.wasm", args: [], expected: s2qExpected },
  { file: "libc-fork-s2q-Oz-lto-opt.wasm", args: [], expected: s2qExpected },
  { file: "libc-fork-wrapper-O2.wasm", args: [], expectFailure: true },
  { file: "libc-fork-wrapper-Oz-lto-opt.wasm", args: [], expectFailure: true },
  {
    file: "libc-fork-start-command.wasm",
    args: ["--enoexec-targets", "/bin/no-start", "/bin/bad-wasm"],
    expected: startCommandExpected,
  },
]

const binaries = new Map<string, Uint8Array<ArrayBuffer>>()
for (const entry of cases) {
  if (binaries.has(entry.file)) continue
  binaries.set(entry.file, new Uint8Array(readFileSync(resolve(directory, entry.file))))
}

const continuationDir = process.env.WAFFLE_CONTINUATION_FIXTURES
const continuationPath = "/continuations.js"
if (continuationDir) {
  // Prepared continuations load the companion driver beside the browser bundle on first fork.
  binaries.set(
    "wafflify.wasm",
    new Uint8Array(readFileSync(new URL("../interrupt/wafflify.wasm", import.meta.url))),
  )
  const manifest = readFileSync(resolve(continuationDir, CONTINUATION_MANIFEST))
  binaries.set(CONTINUATION_MANIFEST, new Uint8Array(manifest))
  const assets: unknown[] = JSON.parse(manifest.toString())
  for (const index of assets.keys()) {
    const file = assetName(index)
    binaries.set(file, new Uint8Array(readFileSync(resolve(continuationDir, file))))
  }
}

async function evaluateContinuation(page: Page, name: string) {
  await page.evaluate(
    async ({ path, name }) => {
      const module: typeof import("./continuation-fork-browser.js") = await import(path)
      await module.runContinuation(name)
    },
    { path: continuationPath, name },
  )
  const errors = await page.pageErrors()
  if (errors.length) throw new Error(`Uncaught page errors: ${errors.join("\n")}`)
}

async function runContinuations(page: Page, context: IsolatedPageContext) {
  const { engine, inFreshBrowser } = context
  // Each bundle owns its own declaration issuer. Start a new document so
  // the Phase 1 page ledger cannot see declarations from the second bundle.
  await page.reload()
  for (const { name, freshPage } of continuationCases) {
    const label = `${engine}: ${name}`
    const run = (target: Page) =>
      bounded(evaluateContinuation(target, name), CASE_HANG_CAP_MS, label)
    try {
      if (freshPage) await inFreshBrowser(run)
      else await run(page)
    } catch (error) {
      throw new Error(`${label}: ${error}`, { cause: error })
    }
    console.log(JSON.stringify({ engine, continuation: name, ok: true }))
  }
}

const requestedEngines = process.argv.slice(2)

await runIsolatedPages({
  label: "fork-libc-browser",
  scratchRoot: process.env.WASI_LIBC_SCRATCH_ROOT,
  port: 0,
  sources: {
    "/tests.js": "libc-fixture-browser.ts",
    ...runtimeHostRoutes,
    ...(continuationDir ? { [continuationPath]: "continuation-fork-browser.ts" } : {}),
  },
  route: (path, headers) => {
    const file = path.startsWith("/") ? path.slice(1) : path
    const asset = binaries.get(file)
    if (!asset) return undefined
    return new Response(asset, {
      headers: {
        ...headers,
        "Content-Type": file === CONTINUATION_MANIFEST ? "application/json" : "application/wasm",
      },
    })
  },
  names: requestedEngines.length > 0 ? requestedEngines : Object.keys(engines),
  parallelEngines: true,
  async evaluate(page, context) {
    const engine = page.context().browser()?.browserType().name()
    const pageErrors: string[] = []
    const recordError = (entry: string) => {
      if (pageErrors.length >= MAX_PAGE_ERRORS) pageErrors.shift()
      pageErrors.push(entry)
    }
    const onPageError = (error: Error) => recordError(`pageerror: ${error.message}`)
    const onConsole = (message: { type(): string; text(): string }) => {
      if (message.type() === "error") recordError(`console.error: ${message.text()}`)
    }
    page.on("pageerror", onPageError)
    page.on("console", onConsole)
    const results = []
    try {
      for (const entry of cases) {
        pageErrors.length = 0
        const report = await evaluateCaseWithDiagnostics(page, engine, entry, pageErrors)
        console.log(
          JSON.stringify({ engine, file: entry.file, args: entry.args, exit: report.exit }),
        )
        assertCaseReport(engine, entry, report)
        results.push({ file: entry.file, args: entry.args, ok: true })
      }
      if (continuationDir) await runContinuations(page, context)
      return { engine, results }
    } finally {
      page.off("pageerror", onPageError)
      page.off("console", onConsole)
    }
  },
})
