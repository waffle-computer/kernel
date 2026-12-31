/**
 * An app that installs the package and lets Vite serve or build it, as docs/getting-started.md says: no option names a file of the
 * runtime, and nothing is copied. In the built one, each file must also come only when it is needed.
 */
import { CORE_FILE, LANES_FILE } from "../../../kernel/core/source.ts"
import { navigateTestPage } from "../../../testing/browser-navigation.ts"
import { guestsApart } from "../runner/kernel-guests.ts"
import { Engine, When } from "../runner/names.ts"
import { TestPage } from "../runner/page.ts"
import { programFile, receiptOf } from "../runner/programs.ts"
import { Site } from "../runner/sites.ts"
import { BROWSERS, MINUTE_MS, ONLY_NEW, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"
import { buildViteApp, Served, serveViteApp } from "../runner/vite-app.ts"
import type { App } from "../vite-app/main.ts"

const READY = "app"
const LOOPBACK = "127.0.0.1"
const LIMIT_MS = 60_000
const PLAIN = "plain"
const FORKER = "forker"
/** Runs JavaScript in its Worker. */
const LANE_GUEST = "jsguest"
/** The same as `plain`, with a section without a meaning behind it. That makes it one for the Worker that checks large programs. */
const LARGE = "large"
const LARGE_BYTES = 1 << 18
/** Number 0, and the size in groups of seven bits, of which each but the last says that one more comes. */
const SECTION = [0, 0x80, 0x80, 0x10]

const PROGRAM_WORKER = "worker.js"
/** The admission Worker is called like the one for programs. Only what Vite puts behind the name tells them apart. */
const ADMISSION_WORKER = "worker.js"
const DISK_WORKER = "disk-worker.js"
/** The display's. */
const SERVICE_WORKER = "service-worker.js"
/** The one that answers programs with JavaScript of their own is called like the one for programs too. */
const LANE_WORKERS = [LANES_FILE, "runner.js", "worker.js"]
const FORK_TOOL = "wafflify.wasm"
const OF_RUNTIME = /(?:worker|runner|wafflify|kernel|kernel-lanes)-[\w-]{8}\.\w+$/
/** Vite answers it with the app's page. */
const NOWHERE = "/assets/not-there.js"
const HASH = /-[\w-]{8}(?=\.\w+$)/

/** The app's programs come from another server, as those of a release do. */
function programServer({ plan, closers }: TestRun): string {
  const bytesOf = async (name: string): Promise<Uint8Array<ArrayBuffer>> =>
    Bun.file(await programFile(plan, `${name}.wasm`)).bytes()
  const largeOne = async (): Promise<Uint8Array<ArrayBuffer>> => {
    const program = await bytesOf(PLAIN)
    const all = new Uint8Array(program.length + SECTION.length + LARGE_BYTES)
    all.set(program)
    all.set(SECTION, program.length)
    return all
  }
  const server = Bun.serve({
    port: 0,
    hostname: LOOPBACK,
    async fetch({ url }) {
      const name = new URL(url).pathname.slice(1).replace(".wasm", "")
      return new Response(await (name === LARGE ? largeOne() : bytesOf(name)), {
        headers: { "access-control-allow-origin": "*", "content-type": "application/wasm" },
      })
    },
  })
  closers.push(() => server.stop(true))
  return server.url.href
}
/** Stands before the server of the built app. */
interface Front {
  /** Every path that somebody has asked for. */
  readonly asked: Set<string>
  /** The server answers these as it does an address that it doesn't know. */
  missing: RegExp | undefined
}
/** No browser keeps any of it, so each page asks for all that it needs. */
function listenIn({ closers }: TestRun, server: string, front: Front): string {
  const listening = Bun.serve({
    port: 0,
    hostname: LOOPBACK,
    async fetch(request) {
      const { pathname, search } = new URL(request.url)
      front.asked.add(pathname)
      const path = front.missing?.test(pathname) ? NOWHERE : pathname + search
      const { status, headers, body } = await fetch(new URL(path, server), {
        headers: { accept: request.headers.get("accept") ?? "*/*" },
      })
      const own = new Headers(headers)
      // Bun has unpacked it.
      own.delete("content-encoding")
      own.delete("content-length")
      own.set("cache-control", "no-store")
      return new Response(body, { status, headers: own })
    },
  })
  closers.push(() => listening.stop(true))
  return listening.url.href
}

type Op = keyof App
type Ask = <Name extends Op>(
  op: Name,
  ...args: Parameters<App[Name]>
) => Promise<Awaited<ReturnType<App[Name]>>>
interface Case {
  readonly name: string
  readonly volume?: string
  /** It is about a file that isn't a script, which the dev server gives only from folders that it knows. */
  readonly isForLinked?: boolean
  /** A file that the server of the built app has lost. */
  readonly missing?: RegExp
  /** What the built app asks for of the runtime's files beside its own scripts. */
  readonly loads: readonly string[]
  readonly says: string | RegExp
  work(ask: Ask, run: TestRun, reload: () => Promise<void>): Promise<string | undefined>
}
/** What becomes of a program with JavaScript of its own, what the app hears, and what becomes of another program after it. */
async function runBoth(ask: Ask, { plan }: TestRun): Promise<string> {
  await ask("adapt", LANE_GUEST, await receiptOf(LANE_GUEST, plan))
  await ask("install", PLAIN)
  const said = await ask("run", LANE_GUEST, "-e", "here")
  const heard = await ask("heard")
  return [said, ...heard, await ask("run", PLAIN, "too")].join("\n")
}
/** The server has lost this file. The app hears the address, and other programs run. */
const without = (what: string, file: string, wanted: string): Case => ({
  name: `a program with JavaScript of its own can't start when ${what} is missing, and others run`,
  missing: new RegExp(`/${file}-`),
  loads: LANE_WORKERS.concat(PROGRAM_WORKER),
  says: new RegExp(
    `^ended with start-failed\n(Error: ${wanted}\n)+plain too\nended with 0$`.replace(
      "ADDRESS",
      `http://127\\.0\\.0\\.1:\\d+/assets/${file}-[\\w-]{8}\\.js`,
    ),
  ),
  work: runBoth,
})
/** The server gives the app's page for this one, which is no module. */
const ofModule = (before: string, file: string, after = ""): RegExp =>
  new RegExp(
    `${before}RuntimeFileError: Could not load http://127\\.0\\.0\\.1:\\d+/assets/${file}-[\\w-]{8}\\.wasm: [^\\n]+${after}`,
  )
const CASES: readonly Case[] = [
  {
    name: "a program runs",
    loads: [PROGRAM_WORKER],
    says: "plain here\nended with 0",
    async work(ask) {
      await ask("install", PLAIN)
      return ask("run", PLAIN, "here")
    },
  },
  {
    name: "a program forks",
    isForLinked: true,
    loads: [FORK_TOOL, PROGRAM_WORKER],
    says: "child\nparent of 3\nended with 0",
    async work(ask, { plan }) {
      await ask("install", FORKER, await receiptOf(FORKER, plan))
      return ask("run", FORKER)
    },
  },
  {
    name: "a large program that nobody has prepared",
    loads: [ADMISSION_WORKER, PROGRAM_WORKER],
    says: "plain too\nended with 0",
    async work(ask) {
      await ask("install", LARGE)
      return ask("run", LARGE, "too")
    },
  },
  {
    name: "a canvas shows a picture",
    loads: [SERVICE_WORKER, PROGRAM_WORKER],
    says: "255,0,0,255",
    async work(ask) {
      await ask("start")
      return ask("show")
    },
  },
  {
    name: "a program with JavaScript of its own",
    loads: LANE_WORKERS.concat(PROGRAM_WORKER),
    says: "adapter: here\nended with 0\nplain too\nended with 0",
    work: runBoth,
  },
  without(
    "that JavaScript",
    "adapter",
    `/usr/bin/${LANE_GUEST} can't run, because its adapter ${LANE_GUEST} \\(ADDRESS\\) failed: .+`,
  ),
  without(
    "the file of its Worker",
    "runner",
    "the Worker for a program with an adapter: cannot load ADDRESS\\. .+",
  ),
  {
    name: "files are there again in the next page",
    volume: "app",
    loads: [DISK_WORKER, PROGRAM_WORKER],
    says: "kept",
    async work(ask, _run, reload) {
      await ask("write", "/file", "kept")
      await ask("stop")
      await reload()
      const text = await ask("read", "/file")
      await ask("stop")
      return text
    },
  },
  ...["disk-worker", "worker"].map((file): Case => ({
    name: `the start says that the file of the ${file} is missing`,
    volume: "lost",
    missing: new RegExp(`/${file}-`),
    loads: [DISK_WORKER, PROGRAM_WORKER],
    says: new RegExp(
      `Worker.*: cannot load http://127\\.0\\.0\\.1:\\d+/assets/${file}-[\\w-]{8}\\.js\\. `,
    ),
    work: (ask) => ask("start"),
  })),
  {
    name: "the start says that the kernel's file is missing",
    missing: /\/kernel-[\w-]{8}\.wasm$/,
    loads: [PROGRAM_WORKER],
    says: ofModule("^", "kernel"),
    work: (ask) => ask("start"),
  },
  {
    name: "a program with JavaScript of its own can't start when the kernel's part for it is missing, and others run",
    missing: /\/kernel-lanes-/,
    loads: [LANES_FILE, PROGRAM_WORKER],
    says: ofModule("^ended with start-failed\n", "kernel-lanes", "\nplain too\nended with 0$"),
    work: runBoth,
  },
]
async function viteApp(run: TestRun): Promise<void> {
  const how = run.plan.part as Served
  // The dev server gives each source as a file of its own, and its pages speak to it over a socket.
  const isBuilt = how === Served.Preview
  const isLinked = how === Served.Linked
  const chosen = run.choose(
    CASES.filter(({ missing, isForLinked }) => (isLinked ? isForLinked : isBuilt || !missing)),
  )
  if (chosen.length === 0) return
  const front: Front = { asked: new Set(), missing: undefined }
  const programs = programServer(run)
  const server = await serveViteApp(run.plan.folder, how)
  run.closers.push(server.end)
  const address = isBuilt ? listenIn(run, server.url, front) : server.url
  const tab = await TestPage.open(run, Site.Package, { ready: READY })
  const ask: Ask = (op, ...args) =>
    tab.evaluate(
      ([name, rest]: [Op, unknown[]]) =>
        (globalThis as unknown as { app: Record<Op, (...args: unknown[]) => never> }).app[name](
          ...rest,
        ),
      [op, args],
    )
  for (const { name, volume = "", missing, loads, says, work } of chosen) {
    const open = async (): Promise<void> => {
      const url = new URL(address)
      url.search = String(new URLSearchParams({ programs, volume }))
      await navigateTestPage(tab.page, url.href)
      await tab.whenReady(tab.page)
    }
    const openAndWork = async (): Promise<string | undefined> => {
      front.asked.clear()
      front.missing = missing
      await open()
      const said = await work(ask, run, open)
      const isRight = says instanceof RegExp ? says.test(said ?? "") : said === says
      if (!isRight) return `got ${JSON.stringify(said)}, wanted ${says}`
      if (!isBuilt) return undefined
      const loaded = Array.from(front.asked, (path) => path.slice(path.lastIndexOf("/") + 1))
        .filter((file) => OF_RUNTIME.test(file))
        .map((file) => file.replace(HASH, ""))
        .toSorted()
      const needs = loads.concat(CORE_FILE).toSorted()
      return String(loaded) === String(needs)
        ? undefined
        : `the page loaded ${loaded}, and needs ${needs}`
    }
    await run.test(name, openAndWork, { limitMs: LIMIT_MS })
  }
}
const suite: Suite = {
  about: "An app that installs the package, served and built by Vite, with no file copied or named",
  engines: BROWSERS,
  kernels: ONLY_NEW,
  parts: Object.values(Served),
  limitMs: 5 * MINUTE_MS,
  when: When.Change,
  // Each browser needs the app built once more, which takes longer than the cases.
  onChange: { [Engine.Chromium]: [Served.Dev, Served.Linked], [Engine.WebKit]: [Served.Preview] },
  usesPackage: true,
  site: () => Site.Package,
  guests: () => guestsApart(PLAIN, FORKER, LANE_GUEST),
  build: buildViteApp,
  run: viteApp,
}
export default suite
