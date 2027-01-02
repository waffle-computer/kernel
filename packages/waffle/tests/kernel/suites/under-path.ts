/**
 * A page that isn't at the root of its site, with all files of the runtime in a folder beside it. The root has none of them. The page
 * is a module once, and once a classic script, as esbuild makes when nobody asks for another format.
 */
import { join } from "node:path"
import type { RuntimeOptions } from "../../../runtime.ts"
import type { PackageOps, Printed } from "../hosts/package-page.ts"
import { kernelOfAnotherBuild, oldKernel } from "../page/old-kernel.ts"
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
  /** Without it the file is right, and only the site's `policy` is wrong. */
  readonly answer?: () => Response | Promise<Response>
  readonly policy?: string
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
  /** The site's policy, which comes with every file. It stays until a case has another one. */
  policy: string | undefined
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
/** The same, and a browser may keep it for longer than any test lasts. */
const kept = (body: BodyInit, type: string): Response =>
  new Response(body, { headers: { "content-type": type, "cache-control": "max-age=3600" } })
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
const siteUnder = (run: TestRun, asked: Asked) => {
  const answer = answersOf(run, asked)
  return async (path: string): Promise<Response> => {
    const response = await answer(path)
    if (asked.policy) response.headers.set("content-security-policy", asked.policy)
    return response
  }
}
const answersOf =
  (run: TestRun, asked: Asked) =>
  async (path: string): Promise<Response> => {
    if (path === PAGE) return typed(HTML[run.plan.part as Form], "text/html")
    const name = path.startsWith(PAGE) ? path.slice(PAGE.length) : undefined
    const place = name && (await fileAt(name, run))
    if (!place) {
      asked.elsewhere.push(path)
      return new Response("", { status: NOT_FOUND })
    }
    if (asked.wrong?.answer && asked.wrong.file === name) {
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
  /** The site's policy. */
  readonly policy?: string
  work(page: TestPage, run: TestRun, asked: Asked): Promise<Output>
}
const REFUSED = `the server refused it (HTTP ${NOT_FOUND})`
const FORBIDDEN = "the page's Content Security Policy forbids WebAssembly"
/** What `docs/guides/bundlers.md` says that a policy needs, and the same without the word for WebAssembly. */
const [STRICT, ENOUGH] = ["script-src 'self'", "script-src 'self' 'wasm-unsafe-eval'"]
const OTHER_VERSION = "the server has no script for it that this page can use"
/** A browser may keep that too. */
const lost = (): Response =>
  new Response("", { status: NOT_FOUND, headers: { "cache-control": "max-age=3600" } })
/** Many servers answer an unknown address with the app's page. */
const appPage = (): Response => kept(HTML[Form.Module], "text/html")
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
const WASM_TYPE = "application/wasm"
/** The server gives another file for the part behind lanes. Later two programs want the right one at the same moment. */
async function afterWrongLanes(
  page: TestPage,
  run: TestRun,
  asked: Asked,
  answer: NonNullable<Wrong["answer"]>,
  why: RegExp,
): Promise<Output> {
  await addPrinter(page, run)
  asked.wrong = { file: LANE_MODULE, answer, says: OTHER_VERSION }
  const first = await ask(page, "run", PRINTER, "-e", "early")
  const [heard, causes] = [await ask(page, "heard"), await ask(page, "causes")]
  const between = await inShell(page)
  const early = unlike(
    [first.out, heard.length, asked.wrongTimes, between.out],
    ["", 1, 1, "again\n"],
  )
  if (early) return { out: "", err: early }
  if (!heard[0]!.includes(saysOf(page, LANE_MODULE, OTHER_VERSION)) || !why.test(causes[0]!))
    return { out: "", err: `the app heard ${heard[0]}, because ${causes[0]}` }
  asked.wrong = undefined
  const both = await Promise.all(
    Array.from({ length: 2 }, () => ask(page, "run", PRINTER, "-e", "here")),
  )
  return { out: both.map(({ out }) => out).join(""), err: both.map(({ err }) => err).join("") }
}
/** The server gives something else for what a mapping needs. Two programs hear of it, and the next one can map again. */
async function afterWrongExchange(
  page: TestPage,
  asked: Asked,
  wrong: Pick<Wrong, "answer" | "says">,
): Promise<Output> {
  asked.wrong = { file: EXCHANGE, ...wrong }
  const both = [await mapping(page), await mapping(page)]
  const heard = await ask(page, "heard")
  const why = unlike(
    both.map(({ out, err }) => out + err),
    Array(2).fill("map: I/O error\n"),
  )
  if (why) return { out: "", err: why }
  const told = `RuntimeFileError: ${saysOf(page, EXCHANGE, wrong.says)}`
  if (heard.length !== 1 || !heard[0]!.startsWith(told))
    return { out: "", err: `the app heard ${JSON.stringify(heard)}` }
  asked.wrong = undefined
  return mapping(page)
}
/** The browser has kept something else from before the server had the right file. No Worker knows that yet, and the first one asks for it. */
async function whenKept(
  page: TestPage,
  asked: Asked,
  answer: NonNullable<Wrong["answer"]>,
): Promise<Output> {
  asked.wrong = { file: EXCHANGE, answer, says: "" }
  await page.evaluate(
    async (file) => void (await (await fetch(file, { cache: "reload" })).arrayBuffer()),
    EXCHANGE,
  )
  asked.wrong = undefined
  const got = await mapping(page)
  const why = unlike([asked.wrongTimes, asked.timesOf(EXCHANGE)], [1, 1])
  return why ? { out: got.out, err: `${got.err}the server was asked: ${why}` } : got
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
    // Only its Worker finds that out: the kernel is of the right build, and wants other imports than the part for lanes.
    name: "two programs with JavaScript of their own, after the server gave the kernel instead of its part for them",
    loads: LANES,
    out: "adapter: here\nadapter: here\n",
    async work(page, run, asked) {
      const kernel = Bun.file((await fileAt(MODULE, run))!)
      return afterWrongLanes(
        page,
        run,
        asked,
        async () => kept(await kernel.bytes(), WASM_TYPE),
        /import/i,
      )
    },
  },
  {
    name: "two programs with JavaScript of their own, after the server gave a part for them of another build",
    loads: LANES,
    out: "adapter: here\nadapter: here\n",
    async work(page, run, asked) {
      const other = await kernelOfAnotherBuild(LANES_FILE)
      return afterWrongLanes(page, run, asked, () => kept(other, WASM_TYPE), /another build/)
    },
  },
  {
    name: "two programs with JavaScript of their own, after the server gave its page instead of the kernel's part for them",
    loads: LANES,
    out: "adapter: here\nadapter: here\n",
    work: (page, run, asked) => afterWrongLanes(page, run, asked, appPage, /CompileError/),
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
    work: (page, _run, asked) => afterWrongExchange(page, asked, { answer: lost, says: REFUSED }),
  },
  {
    name: "a program that maps a file, after the server gave what that needs of another build",
    loads: [EXCHANGE],
    out: MAPPED,
    async work(page, _run, asked) {
      const other = await kernelOfAnotherBuild(EXCHANGE_FILE)
      const answer = () => kept(other, WASM_TYPE)
      return afterWrongExchange(page, asked, { answer, says: OTHER_VERSION })
    },
  },
  {
    name: "a program that maps a file, when the browser has kept that there is nothing for it",
    loads: [EXCHANGE],
    out: MAPPED,
    work: (page, _run, asked) => whenKept(page, asked, lost),
  },
  {
    name: "a program that maps a file, when the browser has kept what that needs of another build",
    loads: [EXCHANGE],
    out: MAPPED,
    async work(page, _run, asked) {
      const other = await kernelOfAnotherBuild(EXCHANGE_FILE)
      return whenKept(page, asked, () => kept(other, WASM_TYPE))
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
    name: "a start after a kernel of another build",
    wrong: {
      file: MODULE,
      answer: async () => kept(await kernelOfAnotherBuild(), WASM_TYPE),
      says: OTHER_VERSION,
    },
    loads: [],
    out: "again\n",
    work: inShell,
  },
  {
    name: "a start with kept files after a kernel for other tables",
    options: SAVED,
    wrong: {
      file: MODULE,
      answer: async () => kept(await oldKernel(), WASM_TYPE),
      says: OTHER_VERSION,
    },
    loads: ["runtime/disk-worker.js"],
    out: "again\n",
    work: inShell,
  },
  {
    name: "a start with kept files under a policy that allows WebAssembly, after one that forbids it",
    options: SAVED,
    wrong: { file: MODULE, policy: STRICT, says: FORBIDDEN },
    policy: ENOUGH,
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
  const visitUnder = async (policy: string | undefined): Promise<void> => {
    if (asked.policy === policy) return
    asked.policy = policy
    await page.reload()
  }
  const start = (options?: RuntimeOptions) => ask(page, "start", { ...options, files: FILES })
  /** Answers what is not right about the start that has to fail. */
  const startWrongly = async (
    wrong: Wrong,
    options?: RuntimeOptions,
  ): Promise<string | undefined> => {
    await visitUnder(wrong.policy)
    asked.wrong = wrong
    const said = (await start(options)) ?? ""
    asked.clear()
    return said.startsWith(`RuntimeFileError: ${saysOf(page, wrong.file, wrong.says)}`)
      ? undefined
      : `the start said ${said}`
  }
  for (const { name, options, loads, out, wrong, policy, work } of chosen) {
    const startAndWork = async (): Promise<string | undefined> => {
      asked.clear()
      const other = wrong && (await startWrongly(wrong, options))
      if (other) return other
      await visitUnder(policy)
      const why = await start(options)
      if (why !== undefined) return `${why}\nRequests for ${MODULE}: ${asked.timesOf(MODULE)}`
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
