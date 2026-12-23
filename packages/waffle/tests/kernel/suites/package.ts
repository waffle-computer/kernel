/** `createRuntime()` with the Workers that the package ships. The other suites start Workers of their own, which can do more. */
import type { RuntimeOptions } from "../../../runtime.ts"
import type { PackageOps } from "../hosts/package-page.ts"
import { kernelGuests } from "../runner/kernel-guests.ts"
import { When } from "../runner/names.ts"
import { TestPage } from "../runner/page.ts"
import { Site } from "../runner/sites.ts"
import { BROWSERS, MINUTE_MS, ONLY_NEW, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"

/** The global of `package-page.ts`. */
const GLOBAL = "app"
/** Each of them looks at many small things, and says at the end that all were right. */
const GUESTS = {
  net: "sockets",
  file: "FIFOs and locks on files",
  wait: "epoll, timers, events and signals as files",
  watch: "watching files",
} as const
const SHELL = "/usr/bin/dash"
const SCRIPT = "seq 1 100000 | head -n 2; (exit 3); echo $?; echo text >note; cat note | wc -c"
const PRINTED = "1\n2\n3\n5\n"
const SAVED: RuntimeOptions = { filesystem: { storage: "opfs", name: "package" } }
const FILE = "/work/kept"
const TEXT = "still here"
const LIMIT_MS = 60_000
/** Every program that the build has not prepared needs it for its first fork. */
const TOOL = "/wafflify.wasm"
const FORKER = "forker"
const NOT_FOUND = 404

type Op = keyof PackageOps
const ask = <Name extends Op>(
  page: TestPage,
  op: Name,
  ...args: Parameters<PackageOps[Name]>
): Promise<Awaited<ReturnType<PackageOps[Name]>>> => {
  const work = ([name, method, rest]: [string, Op, unknown[]]) =>
    (globalThis as unknown as Record<string, Record<Op, (...args: unknown[]) => never>>)[name]![
      method
    ](...rest)
  return page.evaluate(work, [GLOBAL, op, args])
}
const unlike = (got: unknown, wanted: unknown): string | undefined =>
  got === wanted ? undefined : `got ${JSON.stringify(got)}, wanted ${JSON.stringify(wanted)}`

async function prints(
  page: TestPage,
  wanted: string,
  path: string,
  ...args: readonly string[]
): Promise<string | undefined> {
  const { out, err, status } = await ask(page, "run", path, ...args)
  return out === wanted && status === 0 ? undefined : `status ${status}: ${out}${err}`
}
/** The files of one runtime are there for the next one, on another page. */
async function keeps(page: TestPage): Promise<string | undefined> {
  await ask(page, "write", FILE, TEXT)
  await ask(page, "stop")
  await page.reload()
  return (await ask(page, "start", SAVED)) ?? unlike(await ask(page, "read", FILE), TEXT)
}
/** The app hears why a fork has failed, and the next one works. */
async function lacksTool(page: TestPage, lost: Set<string>): Promise<string | undefined> {
  const fork = async () => (await ask(page, "run", `/usr/bin/${FORKER}`)).out
  lost.add(TOOL)
  const got = [await fork(), await ask(page, "heard"), await fork()]
  const reason = `RuntimeFileError: Could not load ${new URL(TOOL, page.url).href}: the server refused it (HTTP ${NOT_FOUND})`
  const wanted = ["no child: I/O error\n", [reason], "child\nparent of 3\n"]
  return unlike(JSON.stringify(got), JSON.stringify(wanted))
}
interface Case {
  readonly name: string
  readonly options: RuntimeOptions
  /** The server doesn't find what is in `lost`, once. */
  work(page: TestPage, lost: Set<string>): Promise<string | undefined>
}
const CASES: readonly Case[] = [
  {
    name: "a shell with pipes",
    options: {},
    work: (page) => prints(page, PRINTED, SHELL, "-c", SCRIPT),
  },
  ...Object.entries(GUESTS).map(([name, what]): Case => ({
    name: what,
    options: {},
    work: (page) => prints(page, `${name}: right\n`, `/usr/bin/${name}`),
  })),
  { name: "the tool for a fork isn't there", options: {}, work: lacksTool },
  { name: "files are kept", options: SAVED, work: keeps },
]
async function shipped(run: TestRun): Promise<void> {
  const chosen = run.choose(CASES)
  if (chosen.length === 0) return
  const lost = new Set<string>()
  const respond = (path: string): Response | undefined =>
    lost.delete(path) ? new Response("", { status: NOT_FOUND }) : undefined
  const page = await TestPage.open(run, Site.Package, { ready: GLOBAL, respond })
  for (const { name, options, work } of chosen) {
    const startAndWork = async () => (await ask(page, "start", options)) ?? work(page, lost)
    await run.test(name, startAndWork, { limitMs: LIMIT_MS, recover: () => page.reload() })
  }
}
const suite: Suite = {
  about: "`createRuntime()` in a page, with the Workers that the package ships",
  engines: BROWSERS,
  kernels: ONLY_NEW,
  parts: ["all"],
  limitMs: 4 * MINUTE_MS,
  when: When.Change,
  site: () => Site.Package,
  guests: () => kernelGuests(...Object.keys(GUESTS), FORKER),
  run: shipped,
}
export default suite
