import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { chromium, firefox, type BrowserContext, type Page } from "playwright"
import { WAFFLIFY_ASSETS } from "../tooling/program-tools-package.js"
import { navigateTestPage } from "../testing/browser-navigation.js"
import {
  cleanupInterruptResources,
  openUnlessTornDown,
} from "../testing/interrupt-browser-runner-control.js"
import {
  checkBrowserTmpdir,
  RUNNER_TMP_PREFIX,
  scratchTemplate,
} from "../testing/browser-tmpdir.js"
import { largeCommand } from "./fixtures/scaled-wasm.js"
import { LARGE_PROGRAM_PATH } from "./large-module-browser.js"
import { runtimeHostSources } from "./runtime-host-sources.js"

// A program of the size of a large desktop application, installed into the filesystem, launched,
// and launched again from the admitted store after a reload, through each backend. Stage timings
// are recorded, not asserted. LARGE_MODULE_REPORT, when set, receives the JSON report.
//
//   bun tests/large-module-browser-runner.ts [chromium] [firefox] [--rounds <n>]
const engines = { chromium, firefox }
type Engine = keyof typeof engines
const PROGRAM_BYTES = 150_000_000
const ROUNDS_FLAG = "--rounds"
const PAGE_LIMIT_MS = 300_000
const ROUND_LIMIT_MS = 600_000
const args = process.argv.slice(2)
const roundsAt = args.indexOf(ROUNDS_FLAG)
const rounds = roundsAt < 0 ? 1 : Number(args.splice(roundsAt, 2)[1])
if (!Number.isSafeInteger(rounds) || rounds < 1) throw Error(`${ROUNDS_FLAG} takes a count`)
const names = args.length ? args : ["chromium"]
for (const name of names) if (!Object.hasOwn(engines, name)) throw Error(`Unknown browser ${name}`)
const RUN_LIMIT_MS = ROUND_LIMIT_MS * rounds * names.length
const report = process.env.LARGE_MODULE_REPORT
const program = largeCommand(PROGRAM_BYTES)
const toolPath = "/" + WAFFLIFY_ASSETS.module
let scratch: string | undefined
let context: BrowserContext | undefined
let contextCreation: Promise<BrowserContext> | undefined
let server: ReturnType<typeof Bun.serve> | undefined
let cleaned: ReturnType<typeof cleanupInterruptResources> | undefined
const results: Record<string, unknown> = { programBytes: program.byteLength }
const previousTmp = process.env.TMPDIR

function cleanup() {
  return (cleaned ??= cleanupInterruptResources([
    {
      name: "browserClosed",
      timeoutMs: 20000,
      run: async () => {
        const owned = context ?? (await contextCreation?.catch(() => undefined))
        await owned?.close()
        context = undefined
        contextCreation = undefined
      },
    },
    { name: "listenerStopped", run: () => server?.stop(true) },
    {
      name: "scratchRemoved",
      run: async () => {
        if (!scratch) return
        if (context) throw new Error("browser context still open; scratch kept")
        await rm(scratch, { recursive: true, force: true })
        if (existsSync(scratch)) throw new Error(`${scratch} still exists`)
      },
    },
  ]))
}

async function finish() {
  const cleanupResults = await cleanup()
  results.cleanup = cleanupResults
  if (cleanupResults.some((result) => !result.ok)) {
    process.exitCode = 1
    results.ok = false
  }
  if (previousTmp === undefined) delete process.env.TMPDIR
  else process.env.TMPDIR = previousTmp
  if (report) await Bun.write(report, JSON.stringify(results, null, 2))
}
const abort = () => {
  void finish().finally(() => process.exit(1))
}
process.once("SIGINT", abort)
process.once("SIGTERM", abort)
const deadline = setTimeout(abort, RUN_LIMIT_MS)

function check(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error(label)
}

type Stage = { name: string; ms: number; detail: { result?: string; source?: string } | null }
type Launch = { stages: Stage[] } & Record<string, unknown>
type Harness = (typeof import("./large-module-browser.js"))["largeModuleHarness"]

async function harness<T>(page: Page, call: keyof Harness, argument?: unknown): Promise<T> {
  return page.evaluate(
    async ([call, argument]) => {
      const { largeModuleHarness }: typeof import("./large-module-browser.js") = await import(
        location.origin + "/main.js"
      )
      const method = largeModuleHarness[call] as (value: unknown) => Promise<unknown>
      return method(argument)
    },
    [call, argument] as const,
  ) as Promise<T>
}

const named = (stages: readonly Stage[], name: string) =>
  stages.filter((stage) => stage.name === name)

async function runEngine(name: Engine, url: string) {
  if (!scratch) throw new Error("scratch missing")
  const profile = join(scratch, `profile-${name}`)
  contextCreation = openUnlessTornDown(
    () => cleaned !== undefined,
    () => engines[name].launchPersistentContext(profile, { headless: true, timeout: 10000 }),
  )
  context = await contextCreation
  const page = context.pages()[0] ?? (await context.newPage())
  page.setDefaultTimeout(PAGE_LIMIT_MS)
  page.on("console", (message) => {
    if (message.type() === "error") console.error(message.text())
  })
  const navigate = async () => {
    await navigateTestPage(page, "about:blank")
    await navigateTestPage(page, url)
  }
  const launches = []
  for (let round = 0; round < rounds; round++) {
    for (const tool of [false, true]) {
      await navigate()
      await harness(page, "clear")
      await navigate()
      const cold = await harness<Launch>(page, "launch", { tool })
      check(named(cold.stages, "admit").length === 1, "cold launch did not admit once")
      check(named(cold.stages, "store-put").length === 1, "admitted module was not stored")
      await navigate()
      const warm = await harness<Launch>(page, "launch", { tool })
      check(named(warm.stages, "admit").length === 0, "reload repeated admission")
      check(
        named(warm.stages, "store-open").some((stage) => stage.detail?.result === "hit"),
        "reload missed the admitted store",
      )
      launches.push({ round, tool, cold, warm })
    }
  }
  const browser = context.browser()?.version() ?? name
  await context.close()
  context = undefined
  contextCreation = undefined
  return { browser, rounds: launches }
}

try {
  scratch = await mkdtemp(scratchTemplate(RUNNER_TMP_PREFIX))
  await checkBrowserTmpdir(scratch, undefined, RUNNER_TMP_PREFIX)
  process.env.TMPDIR = scratch
  const build = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "large-module-browser.ts")].concat(
      Object.values(runtimeHostSources),
    ),
    outdir: scratch,
    target: "browser",
    naming: "[name].js",
  })
  check(build.success, build.logs.map((log) => log.message).join("\n"))
  const bundles: Record<string, string> = { "/main.js": "large-module-browser.js" }
  for (const path of Object.keys(runtimeHostSources)) bundles["/" + path] = path
  const isolation = {
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-embedder-policy": "require-corp",
  }
  const wasm = { ...isolation, "content-type": "application/wasm", "cache-control": "no-store" }
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname
      if (path === toolPath)
        return new Response(
          Bun.file(resolve(import.meta.dir, "../interrupt", WAFFLIFY_ASSETS.module)),
          { headers: wasm },
        )
      if (path === LARGE_PROGRAM_PATH) return new Response(program, { headers: wasm })
      const bundle = bundles[path]
      if (bundle)
        return new Response(Bun.file(join(scratch!, bundle)), {
          headers: { ...isolation, "content-type": "text/javascript" },
        })
      return new Response("<!doctype html><title>Large module</title>", {
        headers: { ...isolation, "content-type": "text/html" },
      })
    },
  })
  const url = `http://127.0.0.1:${server.port}/`
  const engineResults: Record<string, unknown> = {}
  results.engines = engineResults
  for (const name of names as Engine[]) {
    engineResults[name] = await runEngine(name, url)
    console.log(JSON.stringify({ engine: name, ok: true }))
  }
  results.ok = true
} catch (error) {
  results.error = String(error)
  process.exitCode = 1
} finally {
  clearTimeout(deadline)
  process.removeListener("SIGINT", abort)
  process.removeListener("SIGTERM", abort)
  await finish()
}
console.log(JSON.stringify({ ok: results.ok, error: results.error, report }))
