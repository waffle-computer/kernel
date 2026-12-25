/** A page that isn't at the root of its site, one that the browser gives no shared memory, and the cases of `known-cases.ts`. */
import { join } from "node:path"
import type { PreparedReceipt } from "../../../core/wasi/prepared-receipt.ts"
import type { LifeOfPage } from "../../kernel/page/api/life/in-page.ts"
import { type Guest, guestOf } from "../../kernel/runner/guests.ts"
import { When } from "../../kernel/runner/names.ts"
import { TestPage } from "../../kernel/runner/page.ts"
import { planned } from "../../kernel/runner/plan.ts"
import { programFile } from "../../kernel/runner/programs.ts"
import { Site } from "../../kernel/runner/sites.ts"
import { BROWSERS, MINUTE_MS, ONLY_NEW, type Suite } from "../../kernel/runner/suite.ts"
import type { KnownCases } from "./known-cases.ts"
import type { TestRun } from "../../kernel/runner/test-run.ts"
import { navigateTestPage } from "../../../testing/browser-navigation.ts"
import { waitForPageCondition } from "../../../testing/page-wait.ts"

const LIMIT_MS = 90_000
const READY = "life"
const ISOLATED = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
}
const APP = "/app/"
const PAGE = "<!doctype html><link rel=icon href=data:,><script type=module src=./page.js></script>"
const HTML = "text/html"
const CATALOG = join(import.meta.dir, "../../kernel/page/api/catalog")
/** Forks. Its copies for that are made in the page, by a file of the package. */
const FORKER: Guest = { ...guestOf(join(CATALOG, "forks.c")), isApart: true }
/** Nobody has prepared it, so the kernel does that. */
const STRANGER: Guest = { ...guestOf(join(CATALOG, "tool.c")), isUnprepared: true, isApart: true }
/** Large enough for the Worker that checks large programs. */
const LARGE_BYTES = 1024 * 1024

interface InPage {
  readonly life?: LifeOfPage
  readonly knownCases: KnownCases
}

/** One more server for the files of the run's site. It keeps what was asked for. */
class OwnServer {
  readonly asked: string[] = []
  readonly url: string
  constructor(run: TestRun, headers: Readonly<Record<string, string>>) {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async ({ url }) => {
        const { pathname } = new URL(url)
        this.asked.push(pathname)
        const answer = await answerFor(run, pathname)
        for (const [name, value] of Object.entries(headers)) answer.headers.set(name, value)
        return answer
      },
    })
    this.url = server.url.href
    run.closers.push(() => server.stop(true))
  }
}
/** Every file is there twice: at the root, and below the app's path. */
async function answerFor({ plan }: TestRun, path: string): Promise<Response> {
  if (path === "/" || path === APP) return new Response(PAGE, { headers: { "content-type": HTML } })
  const name = path.startsWith(APP) ? path.slice(APP.length) : path.slice(1)
  const program = /^programs\/([\w.-]+)$/.exec(name)?.[1]
  const places = program
    ? [await programFile(plan, program)]
    : [planned.site(plan.folder, Site.Calls), planned.programs(plan.folder, plan.kernel)].map(
        (folder) => join(folder, name),
      )
  for (const place of places)
    if (await Bun.file(place).exists()) return new Response(Bun.file(place))
  return new Response("", { status: 404 })
}

/** Runs in the page. An app that names every Worker that it can name, and uses each file of the package. */
async function useAll(bytes: number): Promise<readonly unknown[]> {
  const { life } = globalThis as unknown as InPage
  const at = (name: string): URL => new URL(name, document.baseURI)
  const load = async (name: string): Promise<Uint8Array<ArrayBuffer>> =>
    new Uint8Array(await (await fetch(at(name))).arrayBuffer())
  const [forks, tool] = await Promise.all([load("forks.wasm"), load("tool.wasm")])
  const large = new Uint8Array(tool.length + bytes)
  large.set(tool)
  // Section 0, its size in five groups of seven bits, and a name of one byte.
  const size = bytes - 6
  const groups = Array.from(
    { length: 5 },
    (_, i) => ((size >>> (7 * i)) & 0x7f) | (i < 4 ? 0x80 : 0),
  )
  large.set([0].concat(groups, [1, 0x78]), tool.length)
  // Some programs of the site were prepared by an older build, so only the receipt of this one goes to the runtime.
  const sha256 = new Uint8Array(await crypto.subtle.digest("SHA-256", forks)).toHex()
  const receipts = (await (await fetch(at("programs/receipts.json"))).json()) as PreparedReceipt[]
  const preparedReceipts = receipts.filter(({ output }) => output.sha256 === sha256)
  if (preparedReceipts.length === 0) throw new Error("nobody has prepared forks.c")
  const runtime = life!.createRuntime({
    workers: {
      program: at("worker.js"),
      disk: at("disk-worker.js"),
      lanes: at("lane-worker.js"),
      runner: at("runner.js"),
    },
    filesystem: { storage: "opfs", name: "app" },
    preparedReceipts,
  })
  try {
    const decoder = new TextDecoder()
    const run = async (path: string, ...args: readonly string[]): Promise<string> =>
      decoder.decode((await runtime.run(path, args)).stdout.bytes)
    const first = await run("/usr/bin/dash", "-c", "echo $(echo hi)")
    await runtime.filesystem.writeFile("/tmp/forks", forks, { mode: 0o755 })
    await runtime.filesystem.writeFile("/tmp/large", large, { mode: 0o755 })
    return [first, await run("/tmp/forks"), await run("/tmp/large")]
  } finally {
    await runtime.dispose()
  }
}
async function belowPath(run: TestRun, tab: TestPage): Promise<string | undefined> {
  const server = new OwnServer(run, ISOLATED)
  await navigateTestPage(tab.page, new URL(APP, server.url).href)
  await tab.whenReady(tab.page)
  const said = await tab.evaluate(useAll, LARGE_BYTES)
  const wanted = ["hi\n", "ab 3\n", "/tmp/large\n"]
  if (JSON.stringify(said) !== JSON.stringify(wanted)) return `got ${JSON.stringify(said)}`
  const outside = server.asked.filter((path) => !path.startsWith(APP))
  if (outside.length === 0) return undefined
  return `the page asked outside of ${APP} for ${Array.from(new Set(outside)).join(" ")}`
}

/** Runs in the page. How a start fails, and whether the page could have another runtime then. */
function startAlone(): readonly string[] {
  const { life } = globalThis as unknown as InPage
  const tryIt = (): string => {
    try {
      life!.createRuntime()
      return "started"
    } catch (error) {
      return String(error)
    }
  }
  return [tryIt(), tryIt()]
}
const isLoaded = (): boolean => document.readyState === "complete"
const hasLife = (): boolean => (globalThis as unknown as InPage).life !== undefined
/** docs/troubleshooting.md and docs/guides/bundlers.md */
const NOT_ISOLATED = "Page runtime requires SharedArrayBuffer and cross-origin isolation"

async function withoutIsolation(run: TestRun, tab: TestPage): Promise<string | undefined> {
  const server = new OwnServer(run, {})
  await navigateTestPage(tab.page, server.url)
  // A module has run by then, or has failed.
  await waitForPageCondition(tab.page, isLoaded)
  if (!(await tab.evaluate(hasLife, undefined))) return "the package can't even be imported"
  const said = await tab.evaluate(startAlone, undefined)
  return said.every((text) => text.includes(NOT_ISOLATED))
    ? undefined
    : `it says ${said.join("; ")}`
}

const PLACES = [
  {
    name: "an app below a path asks for nothing outside of it",
    work: belowPath,
    known:
      "the list of programs, the programs, wafflify.wasm and the Worker that checks large programs always come from the site's root",
  },
  {
    name: "a page without cross-origin isolation is told so, and stays free",
    work: withoutIsolation,
  },
]
const namesInPage = (): ReturnType<KnownCases["names"]> =>
  (globalThis as unknown as InPage).knownCases.names()
const runInPage = (name: string): Promise<string | undefined> =>
  (globalThis as unknown as InPage).knownCases.run(name)

interface PlaceCase {
  readonly name: string
  /** What is wrong in the kernel, if the case is known to fail. */
  readonly known?: string | undefined
  readonly work: () => Promise<string | undefined>
}
async function pagePlaces(run: TestRun): Promise<void> {
  const tab = await TestPage.open(run, Site.Calls, { ready: READY })
  const inPage = (await tab.evaluate(namesInPage, undefined)).map(({ name, known }): PlaceCase => ({
    name,
    known,
    work: () => tab.evaluate(runInPage, name),
  }))
  // The others leave this page.
  const elsewhere = PLACES.map(({ name, known, work }) => ({
    name,
    known,
    work: () => work(run, tab),
  }))
  for (const { name, work, known } of run.choose(inPage.concat(elsewhere)))
    await run.test(name, work, { limitMs: LIMIT_MS, known })
}
const suite: Suite = {
  about: "A page below its site's root or without isolation, and an end whose save fails",
  engines: BROWSERS,
  kernels: ONLY_NEW,
  parts: ["all"],
  limitMs: 5 * MINUTE_MS,
  when: When.Change,
  site: () => Site.Calls,
  guests: () => [FORKER, STRANGER],
  run: pagePlaces,
}
export default suite
