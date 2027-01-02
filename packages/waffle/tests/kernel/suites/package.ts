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
  "file-locks": "FIFOs and locks on files",
  wait: "epoll, timers, events and signals as files",
  watch: "watching files",
} as const
const SHELL = "/usr/bin/dash"
const SCRIPT = "seq 1 100000 | head -n 2; (exit 3); echo $?; echo text >note; cat note | wc -c"
const PRINTED = "1\n2\n3\n5\n"
const savedIn = (name: string): RuntimeOptions => ({ filesystem: { storage: "opfs", name } })
const SAVED = savedIn("package")
const SLOW = savedIn("slow")
const FILE = "/work/kept"
const LATE_FILE = "/work/late"
const TEXT = "still here"
/** What an app hears from `dispose()` when it has waited long enough for the disk. */
const NOT_SAVED = "before all files were saved"
const LIMIT_MS = 60_000
/** Every program that the build has not prepared needs it for its first fork. */
const TOOL = "/wafflify.wasm"
const FORKER = "forker"
/** Runs JavaScript in its Worker. */
const LANE_GUEST = "jsguest"
const NAMES = [
  "cat /etc/hosts /etc/resolv.conf",
  "grep -cE '^(ssh.22/tcp|domain.53/(tcp|udp)|https.443/tcp)$' /etc/services",
  "echo mine > /etc/hosts || echo not for everybody",
].join("; ")
const NAMES_FOUND =
  "127.0.0.1\tlocalhost\n::1\tlocalhost ip6-localhost ip6-loopback\n" +
  "nameserver 127.0.0.1\noptions timeout:5 attempts:2\n4\nnot for everybody\n"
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
/** Ends the runtime and starts the next one, on another page. Answers what the first one said at its end. */
async function startAgain(page: TestPage, options: RuntimeOptions): Promise<string | undefined> {
  const said = await ask(page, "stop")
  await page.reload()
  const why = await ask(page, "start", options)
  if (why !== undefined) throw new Error(`the next runtime does not start: ${why}`)
  return said
}
/** The files of one runtime are there for the next one, or the app has heard that the disk took too long. */
async function keeps(page: TestPage): Promise<string | undefined> {
  await ask(page, "write", FILE, TEXT)
  const said = await startAgain(page, SAVED)
  const got = await ask(page, "read", FILE)
  // The next case is not to wait for this disk.
  await page.reload()
  // A save that was cut short can have made the file before its text.
  if (said?.includes(NOT_SAVED) && TEXT.startsWith(got ?? "")) return undefined
  return unlike(said, undefined) ?? unlike(got, TEXT)
}
/** What is lost was never on the disk, and the app hears that. */
async function tellsLoss(page: TestPage): Promise<string | undefined> {
  await page.reload()
  await ask(page, "playDisk")
  const why = await ask(page, "start", SLOW)
  if (why !== undefined) return why
  await ask(page, "write", FILE, TEXT)
  const early = await ask(page, "run", SHELL, "-c", "sync")
  await ask(page, "holdDisk")
  await ask(page, "write", LATE_FILE, TEXT)
  const said = await startAgain(page, SLOW)
  const files = [await ask(page, "read", FILE), await ask(page, "read", LATE_FILE)]
  await page.reload()
  return said?.includes(NOT_SAVED)
    ? unlike(JSON.stringify([early.status, files]), JSON.stringify([0, [TEXT, undefined]]))
    : `nobody said that it was not saved: ${JSON.stringify({ said, files })}`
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
/** With `files: "/"`, and then with a Worker that the app has made beside it. */
async function runsLane(page: TestPage): Promise<string | undefined> {
  const got = [await ask(page, "lane", "one", false), await ask(page, "lane", "two", true)]
  const wanted = [
    { out: "adapter: one\n", err: "", status: 0, named: 0 },
    { out: "adapter: two\n", err: "", status: 0, named: 2 },
  ]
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
  {
    name: "the files for names and services are there",
    options: {},
    work: (page) => prints(page, NAMES_FOUND, SHELL, "-c", NAMES),
  },
  { name: "a program with JavaScript of its own", options: {}, work: runsLane },
  { name: "the tool for a fork isn't there", options: {}, work: lacksTool },
  { name: "a disk that is too slow", options: {}, work: tellsLoss },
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
  guests: () => kernelGuests(...Object.keys(GUESTS), FORKER, LANE_GUEST),
  run: shipped,
}
export default suite
