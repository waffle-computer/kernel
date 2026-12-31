/**
 * A page that isn't at the root of its site, with all files of the runtime in a folder beside it. The root has none of them. The page
 * is a module once, and once a classic script, as esbuild makes when nobody asks for another format.
 */
import { join } from "node:path"
import type { RuntimeOptions } from "../../../runtime.ts"
import type { PackageOps, Printed } from "../hosts/package-page.ts"
import { oldKernel } from "../page/old-kernel.ts"
import { guestsApart, kernelGuests } from "../runner/kernel-guests.ts"
import { When } from "../runner/names.ts"
import { TestPage } from "../runner/page.ts"
import { planned } from "../runner/plan.ts"
import { programFile, receiptOf } from "../runner/programs.ts"
import { Site } from "../runner/sites.ts"
import { CORE_FILE, LANES_FILE } from "../../../kernel/core/source.ts"
import { EXCHANGE_FILE } from "../../../kernel/shared-memory/exchange/contract.ts"
import { BROWSERS, MINUTE_MS, ONLY_NEW, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"

const READY = "app"
const PAGE = "/apps/one/"
const SCRIPT = "page.js"
const Form = { Module: "module", Classic: "classic" } as const
type Form = (typeof Form)[keyof typeof Form]
const CLASSIC_SITE = "classic-page"
/** Both beside the page: the runtime's files, and a program of the app. */
const FILES = "./runtime/"
const TOOLS = "./tools/"
const RUNTIME = FILES.slice(2)
const MODULE = `${RUNTIME}${CORE_FILE}`
const LANE_MODULE = `${RUNTIME}${LANES_FILE}`
const EXCHANGE = `${RUNTIME}${EXCHANGE_FILE}`
const PLACES_OF_PROGRAMS = [`${RUNTIME}programs/`, TOOLS.slice(2)]
const PLAIN = "/usr/bin/plain"
const PLAIN_FILE = `${TOOLS}plain.wasm`
const PRINTER = "/usr/bin/printer"
/** The app's own, beside its page. */
const ADAPTER = "adapter.js"
const HTML: Readonly<Record<Form, string>> = {
  [Form.Module]:
    "<!doctype html><link rel=icon href=data:,><script type=module src=./page.js></script>",
  [Form.Classic]: "<!doctype html><link rel=icon href=data:,><script src=./page.js></script>",
}
/** It has no `import.meta`, and esbuild leaves nothing in its place. */
const AS_IN_CLASSIC = { "import.meta.url": "undefined" }
const NOT_FOUND = 404
const LIMIT_MS = 60_000
const SHELL = "/usr/bin/dash"
/** Nobody has prepared this copy, and the zeros behind it make it a large one. */
const LARGE = [
  `cp ${PLAIN} /work/large`,
  "printf '\\0\\202\\200\\10\\1x' >>/work/large",
  "head -c 131072 /dev/zero >>/work/large",
  "/work/large ran",
].join("; ")
const SAVED: RuntimeOptions = { filesystem: { storage: "opfs", name: "under-path" } }

/** What a server gives in the place of a file until it is repaired. */
interface Wrong {
  readonly file: string
  readonly answer: () => Response | Promise<Response>
  /** What the page says of it, after the address. */
  readonly says: string
}
/** What the page has got, as seen from its folder, and everywhere else in the site. */
class Asked {
  readonly here: string[] = []
  readonly elsewhere: string[] = []
  /** A page may ask again within one start, so this stays until that start has ended. */
  wrong: Wrong | undefined
  /** How often it got that. */
  wrongTimes = 0
  timesOf(file: string): number {
    return this.here.filter((name) => name === file).length
  }
  clear(): void {
    this.wrong = undefined
    this.wrongTimes = 0
    this.here.length = 0
    this.elsewhere.length = 0
  }
}
const typed = (body: BodyInit, type: string): Response =>
  new Response(body, { headers: { "content-type": type } })
/** The file of the build that has this place here. */
async function fileAt(name: string, { plan }: TestRun): Promise<string | undefined> {
  const programs = PLACES_OF_PROGRAMS.find((folder) => name.startsWith(folder))
  if (programs) return programFile(plan, name.slice(programs.length))
  const site = planned.site(plan.folder, Site.Package)
  if (name === ADAPTER) return join(site, name)
  if (name === SCRIPT)
    return join(plan.part === Form.Classic ? join(plan.folder, CLASSIC_SITE) : site, name)
  return name.startsWith(RUNTIME) ? join(site, name.slice(RUNTIME.length)) : undefined
}
const siteUnder =
  (run: TestRun, asked: Asked) =>
  async (path: string): Promise<Response> => {
    if (path === PAGE) return typed(HTML[run.plan.part as Form], "text/html")
    const name = path.startsWith(PAGE) ? path.slice(PAGE.length) : undefined
    const place = name && (await fileAt(name, run))
    if (!place) {
      asked.elsewhere.push(path)
      return new Response("", { status: NOT_FOUND })
    }
    if (asked.wrong?.file === name) {
      asked.wrongTimes++
      return asked.wrong.answer()
    }
    asked.here.push(name)
    const file = Bun.file(place)
    return typed(file, file.type)
  }
type Op = keyof PackageOps
const ask = <Name extends Op>(
  page: TestPage,
  op: Name,
  ...args: Parameters<PackageOps[Name]>
): Promise<Awaited<ReturnType<PackageOps[Name]>>> => {
  const work = ([method, rest]: [Op, unknown[]]) =>
    (globalThis as unknown as { app: Record<Op, (...args: unknown[]) => never> }).app[method](
      ...rest,
    )
  return page.evaluate(work, [op, args])
}
/** Nothing when it is right. */
const unlike = (got: unknown, wanted: unknown): string | undefined =>
  JSON.stringify(got) === JSON.stringify(wanted)
    ? undefined
    : `got ${JSON.stringify(got)}, wanted ${JSON.stringify(wanted)}`

type Output = Pick<Printed, "out" | "err">
interface Case {
  readonly name: string
  readonly options?: RuntimeOptions
  /** What the runtime has to load for it, beside what every start needs. */
  readonly loads: readonly string[]
  readonly out: string
  /** The start before this one gets it, and fails. */
  readonly wrong?: Wrong
  work(page: TestPage, run: TestRun, asked: Asked): Promise<Output>
}
const REFUSED = `the server refused it (HTTP ${NOT_FOUND})`
const OTHER_VERSION = "the server has no script for it that this page can use"
const lost = (): Response => new Response("", { status: NOT_FOUND })
/** Many servers answer an unknown address with the app's page. */
const appPage = (): Response => typed(HTML[Form.Module], "text/html")
const mapping = (page: TestPage) => ask(page, "run", "/usr/bin/maps", "/work/mapped")
const MAPPED = "stored in a mapping\n"
const inShell = (page: TestPage) => ask(page, "run", SHELL, "-c", "echo again")
const LANES = [
  LANE_MODULE,
  "runtime/lane-worker.js",
  "runtime/runner.js",
  "tools/jsguest.wasm",
  ADAPTER,
]
async function addPrinter(page: TestPage, { plan }: TestRun): Promise<void> {
  const prepared = await receiptOf("jsguest", plan)
  const files = { adapter: `./${ADAPTER}`, file: `${TOOLS}jsguest.wasm` }
  await ask(page, "adapt", PRINTER, { ...files, prepared })
}
/** A server that is updated can have another file there for a while, and a browser may keep that. */
const KEPT = { "content-type": "application/wasm", "cache-control": "max-age=3600" }
/** The server gives the kernel itself for the part behind lanes. Later two programs want the right one at the same moment. */
async function afterWrongLanes(page: TestPage, run: TestRun, asked: Asked): Promise<Output> {
  const kernel = (await fileAt(MODULE, run))!
  await addPrinter(page, run)
  asked.wrong = {
    file: LANE_MODULE,
    answer: () => new Response(Bun.file(kernel), { headers: KEPT }),
    says: OTHER_VERSION,
  }
  const first = await ask(page, "run", PRINTER, "-e", "early")
  const [heard, causes] = [await ask(page, "heard"), await ask(page, "causes")]
  const between = await inShell(page)
  const early = unlike(
    [first.out, heard.length, asked.wrongTimes, between.out],
    ["", 1, 1, "again\n"],
  )
  if (early) return { out: "", err: early }
  if (!heard[0]!.includes(saysOf(page, LANE_MODULE, OTHER_VERSION)) || !/import/i.test(causes[0]!))
    return { out: "", err: `the app heard ${heard[0]}, because ${causes[0]}` }
  asked.wrong = undefined
  const both = await Promise.all(
    Array.from({ length: 2 }, () => ask(page, "run", PRINTER, "-e", "here")),
  )
  return { out: both.map(({ out }) => out).join(""), err: both.map(({ err }) => err).join("") }
}
const saysOf = ({ url }: TestPage, file: string, says: string): string =>
  `Could not load ${new URL(PAGE.slice(1) + file, url).href}: ${says}`
const CASES: readonly Case[] = [
  {
    name: "a fork",
    loads: ["runtime/wafflify.wasm"],
    out: "child\nparent of 3\n",
    work: (page) => ask(page, "run", "/usr/bin/forker"),
  },
  {
    name: "a program of the app that is loaded when it is wanted",
    loads: ["tools/plain.wasm"],
    out: "plain here\n",
    async work(page) {
      await ask(page, "offer", PLAIN, PLAIN_FILE)
      return ask(page, "run", PLAIN, "here")
    },
  },
  {
    name: "a large program that somebody has brought along",
    loads: ["runtime/admission-worker.js"],
    out: "plain ran\n",
    async work(page) {
      await ask(page, "offer", PLAIN, PLAIN_FILE)
      return ask(page, "run", SHELL, "-c", LARGE)
    },
  },
  {
    name: "a program with JavaScript of its own",
    loads: LANES,
    out: "adapter: here\n",
    async work(page, run) {
      await addPrinter(page, run)
      return ask(page, "run", PRINTER, "-e", "here")
    },
  },
  {
    name: "a program with JavaScript of its own, after the server had lost the kernel's part for it",
    loads: LANES,
    out: "adapter: here\n",
    async work(page, run, asked) {
      await addPrinter(page, run)
      asked.wrong = { file: LANE_MODULE, answer: lost, says: REFUSED }
      const first = await ask(page, "run", PRINTER, "-e", "early")
      const heard = String(await ask(page, "heard"))
      if (first.out !== "" || !heard.includes(saysOf(page, LANE_MODULE, REFUSED)))
        return { out: first.out, err: `the app heard ${heard}` }
      asked.wrong = undefined
      return ask(page, "run", PRINTER, "-e", "here")
    },
  },
  {
    name: "two programs with JavaScript of their own, after the server gave the kernel instead of its part for them",
    loads: LANES,
    out: "adapter: here\nadapter: here\n",
    work: afterWrongLanes,
  },
  {
    name: "a program that maps a file",
    loads: [EXCHANGE],
    out: MAPPED,
    async work(page, _run, asked) {
      await inShell(page)
      const early = asked.timesOf(EXCHANGE)
      if (early !== 0) return { out: "", err: `${EXCHANGE} was wanted before anybody mapped` }
      return mapping(page)
    },
  },
  {
    name: "a program that maps a file, after the server had lost what that needs",
    loads: [EXCHANGE],
    out: MAPPED,
    async work(page, _run, asked) {
      asked.wrong = { file: EXCHANGE, answer: lost, says: REFUSED }
      const both = [await mapping(page), await mapping(page)]
      const heard = await ask(page, "heard")
      const why = unlike(
        [both.map(({ out, err }) => out + err), heard],
        [
          Array(2).fill("map: I/O error\n"),
          [`RuntimeFileError: ${saysOf(page, EXCHANGE, REFUSED)}`],
        ],
      )
      if (why) return { out: "", err: why }
      asked.wrong = undefined
      return mapping(page)
    },
  },
  {
    name: "files that are kept",
    options: SAVED,
    loads: ["runtime/disk-worker.js"],
    out: "kept\n",
    work: (page) => ask(page, "run", SHELL, "-c", "echo kept >/work/file; cat /work/file"),
  },
  {
    name: "kept files in the next runtime",
    options: SAVED,
    loads: ["runtime/disk-worker.js"],
    out: "kept\n",
    async work(page, _run, asked) {
      await ask(page, "run", SHELL, "-c", "echo kept >/work/next")
      asked.clear()
      const why = await ask(page, "start", { ...SAVED, files: FILES })
      if (why !== undefined) return { out: "", err: why }
      return ask(page, "run", SHELL, "-c", "cat /work/next")
    },
  },
  {
    name: "a start after the kernel was missing",
    wrong: { file: MODULE, answer: lost, says: REFUSED },
    loads: [],
    out: "again\n",
    work: inShell,
  },
  {
    name: "a start after the server gave its page instead of the kernel",
    wrong: { file: MODULE, answer: appPage, says: OTHER_VERSION },
    loads: [],
    out: "again\n",
    work: inShell,
  },
  {
    name: "a start with kept files after a kernel for other tables",
    options: SAVED,
    wrong: {
      file: MODULE,
      answer: async () => typed(await oldKernel(), "application/wasm"),
      says: OTHER_VERSION,
    },
    loads: ["runtime/disk-worker.js"],
    out: "again\n",
    work: inShell,
  },
]
async function underPath(run: TestRun): Promise<void> {
  const chosen = run.choose(CASES)
  if (chosen.length === 0) return
  const asked = new Asked()
  const page = await TestPage.open(run, Site.Package, {
    ready: READY,
    path: PAGE,
    respond: siteUnder(run, asked),
  })
  for (const { name, options, loads, out, wrong, work } of chosen) {
    const start = () => ask(page, "start", { ...options, files: FILES })
    const startAndWork = async (): Promise<string | undefined> => {
      asked.clear()
      if (wrong) {
        asked.wrong = wrong
        const said = (await start()) ?? ""
        if (!said.includes(saysOf(page, wrong.file, wrong.says))) return `the start said ${said}`
        asked.clear()
      }
      const why = await start()
      if (why !== undefined) return why
      const got = await work(page, run, asked)
      const missing = loads.filter((file) => !asked.here.includes(file))
      const times = [MODULE, LANE_MODULE].map((file) => asked.timesOf(file))
      const wanted = [MODULE, LANE_MODULE].map((file) =>
        Number(file === MODULE || loads.includes(file)),
      )
      return unlike([got.out, got.err, missing, times, asked.elsewhere], [out, "", [], wanted, []])
    }
    await run.test(name, startAndWork, { limitMs: LIMIT_MS, recover: () => page.reload() })
  }
}
/** The page as the package's own source makes it. That of the other part finds the runtime's files at the root by itself. */
async function buildClassic(folder: string): Promise<void> {
  const { outputs } = await Bun.build({
    entrypoints: [join(import.meta.dir, "../hosts/package-page.ts")],
    target: "browser",
    format: "iife",
    define: AS_IN_CLASSIC,
  })
  await Bun.write(join(folder, CLASSIC_SITE, SCRIPT), outputs[0]!)
}
const suite: Suite = {
  about: "A page under a path of its site, with the runtime's files in a folder beside it",
  engines: BROWSERS,
  kernels: ONLY_NEW,
  parts: Object.values(Form),
  limitMs: 4 * MINUTE_MS,
  when: When.Change,
  site: () => Site.Package,
  guests: () => kernelGuests("forker", "maps").concat(guestsApart("plain", "jsguest")),
  build: buildClassic,
  run: underPath,
}
export default suite
