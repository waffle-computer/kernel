/**
 * Files that the page loads only when a program needs them, and that then don't come as they should.
 *
 * The page loads the tool for `fork` when a program that the build has not prepared forks for the first time. Here it
 * comes late, cut off, wrong or not at all. The `fork` must end with an error number, and the next one must work.
 */
import { untilObserved } from "../../../testing/page-wait.ts"
import { kernelGuests } from "../runner/kernel-guests.ts"
import { type Ended, KernelPage } from "../runner/kernel-page.ts"
import { When } from "../runner/names.ts"
import { Site } from "../runner/sites.ts"
import { MINUTE_MS, ONLY_NEW, PAGES, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"

const TOOL = "/wafflify.wasm"
/** Prepares large programs that somebody has brought along. */
const ADMISSION = "/admission-worker.js"
/** A copy of a program that nobody has prepared, with 128 KiB of zeros in a section of its own, which make it large. */
const LARGE = [
  "cp /usr/bin/plain /work/large",
  "printf '\\0\\202\\200\\10\\1x' >>/work/large",
  "head -c 131072 /dev/zero >>/work/large",
  "/work/large ran",
].join("; ")
const FORKER = "/usr/bin/forker"
const LIMIT_MS = 40_000
/** How long the page waits for the tool here. */
const TOOL_MS = 1500
const SEEN_MS = 20_000
const FORKED = "child\nparent of 3\n"
const FAILED = "no child: I/O error\n"
const KILLED = 137
const NOT_FOUND = 404
const UNAVAILABLE = 503
const HTTP_OK = 200
/** Any module that isn't the tool. */
const EMPTY_MODULE = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0])
const HTML = { "content-type": "text/html" }
const KEEP = { "cache-control": "public, max-age=3600" }

/** What the page's owner hears. */
interface Told {
  readonly name: string
  readonly url?: string
  readonly status?: number
  readonly reason?: string
}
type Answer = () => Response | Promise<Response>
const refuses =
  (status: number, headers?: Record<string, string>): Answer =>
  () =>
    new Response("", { status, headers })
const silent: Answer = () => new Promise(() => {})
/** Until then the browser has the beginning. It asks again by itself when a connection ends without any answer. */
const CUT_MS = 100
/** The beginning of a module, and then `end`. */
const begun =
  (end: (stream: ReadableStreamDefaultController<Uint8Array>) => void): Answer =>
  () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(stream) {
          stream.enqueue(EMPTY_MODULE)
          end(stream)
        },
      }),
    )

const cut: Answer = begun((stream) => setTimeout(() => stream.error(), CUT_MS))

class ToolPage {
  answers: Answer[] = []
  requests = 0
  /** The server doesn't have this one. */
  missing: string | undefined
  page!: KernelPage
  static async open(run: TestRun): Promise<ToolPage> {
    const opened = new ToolPage()
    const respond = (path: string): Response | Promise<Response> | undefined => {
      if (path === opened.missing) return new Response("", { status: NOT_FOUND })
      if (path !== TOOL) return undefined
      opened.requests++
      return opened.answers.shift()?.()
    }
    opened.page = await KernelPage.open(run, { respond })
    return opened
  }
  /** A fresh page, which gets these answers before it gets the tool. */
  async begin(answers: readonly Answer[], forkToolMs?: number): Promise<void> {
    this.answers = Array.from(answers)
    this.requests = 0
    const { tab } = this.page
    await tab.page.unroute(`**${TOOL}`)
    await tab.reload()
    await tab.evaluate(listen, undefined)
    await this.page.boot({ workers: 2, warm: 2, forkToolMs })
  }
  told = (): Promise<readonly Told[]> =>
    this.page.tab.evaluate(() => (globalThis as unknown as { told: Told[] }).told, undefined)
  fork = (worker = 0): Promise<Ended> => this.page.call("on", worker, "sh", "", { argv: [FORKER] })
}
/** Runs in the page, before the kernel looks for `console.error`. */
function listen(): void {
  const told: Told[] = []
  const { error } = console
  Object.assign(globalThis, { told })
  console.error = (...what: unknown[]) => {
    error(...what)
    const { name, url, status, reason } = what[0] as Told
    told.push({ name, url, status, reason })
  }
}
/** Answers the lines of what differs. */
function differences(pairs: readonly (readonly [what: string, got: unknown, wanted: unknown])[]) {
  return pairs
    .map(([what, got, wanted]) => [what, JSON.stringify(got), JSON.stringify(wanted)])
    .filter(([, got, wanted]) => got !== wanted)
    .map(([what, got, wanted]) => `${what}: ${got}, not ${wanted}`)
    .join("\n")
}
type Work = (tool: ToolPage) => Promise<string>

/** A first fork that fails, and a second one that works. */
interface Failure {
  readonly answers: readonly Answer[]
  /** How often the page asks before it gives up. */
  readonly requests: number
  readonly reason: string
  readonly status?: number
  readonly isLate?: boolean
}
const fails =
  ({ answers, requests, reason, status, isLate }: Failure): Work =>
  async (tool) => {
    await tool.begin(answers, isLate ? TOOL_MS : undefined)
    const first = await tool.fork()
    const asked = tool.requests
    const second = await tool.fork()
    const url = new URL(TOOL, tool.page.tab.url).href
    return differences([
      ["the first fork", first.out, FAILED],
      ["requests", asked, requests],
      ["the page heard", await tool.told(), [{ name: "RuntimeFileError", url, status, reason }]],
      ["the next fork", second.out, FORKED],
      ["requests in the end", tool.requests, requests + 1],
      ["it came after the limit", isLate !== true || first.ms >= TOOL_MS, true],
    ])
  }
async function dropped(tool: ToolPage): Promise<string> {
  await tool.begin([])
  const { page } = tool.page.tab
  let drops = 0
  await page.route(`**${TOOL}`, (route) => {
    drops++
    return route.abort()
  })
  const first = await tool.fork()
  await page.unroute(`**${TOOL}`)
  const second = await tool.fork()
  const told = await tool.told()
  return differences([
    ["the first fork", first.out, FAILED],
    ["requests", drops, 2],
    ["the page heard", told.map(({ reason }) => reason), ["unreachable"]],
    ["the next fork", second.out, FORKED],
  ])
}
async function passes(tool: ToolPage): Promise<string> {
  await tool.begin([refuses(UNAVAILABLE)])
  const { out } = await tool.fork()
  return differences([
    ["the fork", out, FORKED],
    ["requests", tool.requests, 2],
    ["the page heard", await tool.told(), []],
  ])
}
/** Some in one Worker, and some in the other. */
async function forkTogether(tool: ToolPage): Promise<readonly string[]> {
  const ended = await Promise.all([0, 0, 1, 1].map((worker) => tool.fork(worker)))
  return ended.map(({ out }) => out)
}
async function together(tool: ToolPage): Promise<string> {
  await tool.begin([])
  return differences([
    ["the forks", await forkTogether(tool), Array(4).fill(FORKED)],
    ["requests", tool.requests, 1],
    ["the page heard", await tool.told(), []],
  ])
}
/** Those that ask while there is a request share it. One that comes after its answer asks anew, and that is right. */
async function togetherInVain(tool: ToolPage): Promise<string> {
  await tool.begin(Array(4).fill(refuses(NOT_FOUND)))
  return differences([
    ["the forks", await forkTogether(tool), Array(4).fill(FAILED)],
    ["what the page heard for each request", (await tool.told()).length, tool.requests],
  ])
}
/** The one that waits for the tool doesn't have to wait for the limit. */
async function killed(tool: ToolPage): Promise<string> {
  await tool.begin([silent])
  const { page } = tool
  const printed = (): Promise<string> => page.call("printed")
  await page.call("begin", `exec ${FORKER} waits`)
  await untilObserved(async () => tool.requests === 1, "a request for the tool", SEEN_MS)
  const pid = (await printed()).trim()
  const { status } = await page.sh(`kill -9 ${pid}`)
  await untilObserved(async () => (await printed()).includes("status"), "the end", SEEN_MS)
  const out = await printed()
  const next = await tool.fork()
  return differences([
    ["the kill", status, 0],
    ["the program", out, `${pid}\nstatus ${KILLED} `],
    ["the page heard", await tool.told(), []],
    ["the next fork", next.out, FORKED],
    ["requests", tool.requests, 2],
  ])
}
async function noAdmission(tool: ToolPage): Promise<string> {
  await tool.begin([])
  const { page } = tool
  const run = (): Promise<Ended> => page.sh(LARGE)
  tool.missing = ADMISSION
  const without = await run()
  tool.missing = undefined
  const said = await page.call<string>("diagnostics")
  const reason = `cannot load ${ADMISSION}. The app has to serve it.`
  const again = await run()
  return differences([
    ["without it", without.out, ""],
    ["the kernel names it", said.includes(reason) || said, true],
    ["when it is there", again.out, "plain ran\n"],
  ])
}
const CASES: Readonly<Record<string, Work>> = {
  "the connection is dropped": dropped,
  "the file is cut off": fails({
    answers: [cut, cut],
    requests: 2,
    reason: "unreachable",
    status: HTTP_OK,
  }),
  "it isn't there": fails({
    answers: [refuses(NOT_FOUND)],
    requests: 1,
    reason: "refused",
    status: NOT_FOUND,
  }),
  "the server is down for a moment": passes,
  "the server is down": fails({
    answers: [refuses(UNAVAILABLE), refuses(UNAVAILABLE)],
    requests: 2,
    reason: "refused",
    status: UNAVAILABLE,
  }),
  "a page comes instead": fails({
    answers: [() => new Response("<!doctype html>", { headers: HTML })],
    requests: 1,
    reason: "invalid",
    status: HTTP_OK,
  }),
  "another module comes instead": fails({
    answers: [() => new Response(EMPTY_MODULE)],
    requests: 1,
    reason: "invalid",
    status: HTTP_OK,
  }),
  "no answer comes": fails({ answers: [silent], requests: 1, reason: "unreachable", isLate: true }),
  "the file stops in the middle": fails({
    answers: [begun(() => {})],
    requests: 1,
    reason: "unreachable",
    status: HTTP_OK,
    isLate: true,
  }),
  "a program is killed while it waits": killed,
  "four fork together": together,
  "four fork together, and it isn't there": togetherInVain,
  "a large program, and what prepares it isn't there": noAdmission,
  // Last, because a kernel that takes what the browser keeps gets it in all later cases.
  "the browser keeps the answer that it isn't there": fails({
    answers: [refuses(NOT_FOUND, KEEP)],
    requests: 1,
    reason: "refused",
    status: NOT_FOUND,
  }),
  "the browser keeps the page that came instead": fails({
    answers: [() => new Response("<!doctype html>", { headers: { ...HTML, ...KEEP } })],
    requests: 1,
    reason: "invalid",
    status: HTTP_OK,
  }),
}

async function forkTool(run: TestRun): Promise<void> {
  const chosen = run.choose(Object.entries(CASES).map(([name, work]) => ({ name, work })))
  if (chosen.length === 0) return
  const tool = await ToolPage.open(run)
  for (const { name, work } of chosen)
    await tool.page.test(name, async () => (await work(tool)) || undefined, LIMIT_MS)
}
const suite: Suite = {
  about: "The tool for fork and other files that come late, cut off, wrong or not at all",
  engines: PAGES,
  kernels: ONLY_NEW,
  usesNewLibrary: true,
  parts: ["all"],
  limitMs: 8 * MINUTE_MS,
  when: When.Change,
  site: () => Site.New,
  guests: () => kernelGuests("forker", "plain"),
  run: forkTool,
}
export default suite
