/** A page that isn't at the root of its site, with all files of the runtime in a folder beside it. The root has none of them. */
import { join } from "node:path"
import type { RuntimeOptions } from "../../../runtime.ts"
import type { PackageOps } from "../hosts/package-page.ts"
import { guestsApart, kernelGuests } from "../runner/kernel-guests.ts"
import { When } from "../runner/names.ts"
import { TestPage } from "../runner/page.ts"
import { planned } from "../runner/plan.ts"
import { programFile } from "../runner/programs.ts"
import { Site } from "../runner/sites.ts"
import { BROWSERS, MINUTE_MS, ONLY_NEW, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"

const READY = "app"
const PAGE = "/apps/one/"
const SCRIPT = "page.js"
/** Both beside the page: the runtime's files, and a program of the app. */
const FILES = "./runtime/"
const TOOLS = "./tools/"
const RUNTIME = FILES.slice(2)
const PLACES_OF_PROGRAMS = [`${RUNTIME}programs/`, TOOLS.slice(2)]
const PLAIN = "/usr/bin/plain"
const PLAIN_FILE = `${TOOLS}plain.wasm`
const HTML = "<!doctype html><link rel=icon href=data:,><script type=module src=./page.js></script>"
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

/** What the page has asked for, as seen from its folder, and everywhere else in the site. */
class Asked {
  readonly here = new Set<string>()
  readonly elsewhere: string[] = []
  clear(): void {
    this.here.clear()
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
  if (name === SCRIPT) return join(site, name)
  return name.startsWith(RUNTIME) ? join(site, name.slice(RUNTIME.length)) : undefined
}
const siteUnder =
  (run: TestRun, asked: Asked) =>
  async (path: string): Promise<Response> => {
    if (path === PAGE) return typed(HTML, "text/html")
    const name = path.startsWith(PAGE) ? path.slice(PAGE.length) : undefined
    const place = name && (await fileAt(name, run))
    if (!place) {
      asked.elsewhere.push(path)
      return new Response("", { status: NOT_FOUND })
    }
    asked.here.add(name)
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

interface Case {
  readonly name: string
  readonly options?: RuntimeOptions
  /** What the runtime has to load for it, beside what every start needs. */
  readonly loads: readonly string[]
  readonly out: string
  work(page: TestPage): Promise<{ readonly out: string; readonly err: string }>
}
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
    name: "files that are kept",
    options: SAVED,
    loads: ["runtime/disk-worker.js"],
    out: "kept\n",
    work: (page) => ask(page, "run", SHELL, "-c", "echo kept >/work/file; cat /work/file"),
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
  for (const { name, options, loads, out, work } of chosen) {
    const startAndWork = async (): Promise<string | undefined> => {
      asked.clear()
      const why = await ask(page, "start", { ...options, files: FILES })
      if (why !== undefined) return why
      const got = await work(page)
      const missing = loads.filter((file) => !asked.here.has(file))
      return unlike([got.out, got.err, missing, asked.elsewhere], [out, "", [], []])
    }
    await run.test(name, startAndWork, { limitMs: LIMIT_MS, recover: () => page.reload() })
  }
}
const suite: Suite = {
  about: "A page under a path of its site, with the runtime's files in a folder beside it",
  engines: BROWSERS,
  kernels: ONLY_NEW,
  parts: ["all"],
  limitMs: 4 * MINUTE_MS,
  when: When.Change,
  site: () => Site.Package,
  guests: () => kernelGuests("forker").concat(guestsApart("plain")),
  run: underPath,
}
export default suite
