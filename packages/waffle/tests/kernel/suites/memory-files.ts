/** A page without a volume: how much its files may have, and the Worker that keeps what the shared pages have no room for. */
import { join } from "node:path"
import { untilObserved } from "../../../testing/page-wait.ts"
import { guestOf } from "../runner/guests.ts"
import { kernelGuests, USUAL } from "../runner/kernel-guests.ts"
import { type BootOptions, KernelPage } from "../runner/kernel-page.ts"
import { When } from "../runner/names.ts"
import { Site } from "../runner/sites.ts"
import { MINUTE_MS, ONLY_NEW, PAGES, type Suite } from "../runner/suite.ts"
import { isSilenced, silenceFirst } from "../runner/silent-worker.ts"
import type { TestRun } from "../runner/test-run.ts"

const PAGE = 4096
const MIB = 1 << 20
const MAPPED = guestOf(join(import.meta.dir, "../guests/memory/mapped.c"))
const MANY_FILES = guestOf(join(import.meta.dir, "../guests/memory/many-files.c"))
/** The same as somebody brings it. What was prepared may not change any more. */
const LARGE = { ...MAPPED, name: "mapped-large", isApart: true, isUnprepared: true }
const LIMIT_MS = 60_000
/** What the page has when it asks for nothing. */
const USUAL_PAGES = (512 * MIB) / PAGE
/** 2 MB of shared pages, so that most of every file is with the Worker. */
const TIGHT: BootOptions = { pages: 512 }
/** `seq 1 4000000` on Linux, with its `cksum`. */
const NUMBERS = { bytes: 30_888_896, sum: "2466756779 30888896" }
/** So many bytes may be missing or too many: the volume's own lists count, and it looks at the limit only when it saves. */
const LEEWAY = 32 * MIB

/** The lock that a disk Worker holds as long as it lives. */
const DISK_LOCK = "disk:"
const DISK_SCRIPT = "/disk-worker.js"
const PROGRAMS_PUT = 0o755
/** More than any program that we know. */
const LARGE_BYTES = 100 * MIB

interface Counted {
  Worker: typeof Worker
  madeForDisk: number
}
/** How the site answers a page that asks for the script of the disk Worker. */
interface Script {
  /** It takes so long. */
  ms: number
  /** It fails so many times. */
  failures: number
}
interface Holding {
  /** Sends what was held back. */
  goAhead?: () => void
}

// These run in the page.
const countLocks = async (prefix: string): Promise<number> =>
  (await navigator.locks.query()).held!.filter(({ name }) => name!.startsWith(prefix)).length
/** Puts a program there with so many bytes behind it that nobody reads, in a section of its own. */
async function putLarge([bytes, mode]: readonly [number, number]): Promise<void> {
  const program = new Uint8Array(await (await fetch("/mapped-large.wasm")).arrayBuffer())
  const large = new Uint8Array(program.length + bytes)
  large.set(program)
  // Its size in five groups of seven bits, and a name of one byte.
  const groups = Array.from({ length: 5 }, (_, at) => ((bytes - 6) >>> (7 * at)) & 0x7f)
  const size = groups.map((group, at) => (at < 4 ? group | 0x80 : group))
  large.set([0].concat(size, [1, 0x78]), program.length)
  const { lab } = globalThis as unknown as { lab(...call: unknown[]): Promise<void> }
  await lab("put", "/work/large", large, mode)
}

/** Counts the Workers for the disk that this page makes from here on, whether they ever get to their first line or not. */
function countMade(): void {
  const counted = globalThis as unknown as Counted
  counted.madeForDisk = 0
  counted.Worker = class extends Worker {
    constructor(script: string | URL, options?: WorkerOptions) {
      super(script, options)
      if (String(script).includes("disk-worker")) counted.madeForDisk++
    }
  }
}
const readMade = (): number => (globalThis as unknown as Counted).madeForDisk

/** From here on the page can't tell a Worker that it may touch the store. */
function holdGoAhead(): void {
  const { postMessage } = Worker.prototype
  Worker.prototype.postMessage = function (this: Worker, message: unknown): void {
    const send = (): void => postMessage.call(this, message)
    if (!Object.hasOwn(message as object, "goAhead")) return send()
    ;(globalThis as Holding).goAhead = send
    Worker.prototype.postMessage = postMessage
  }
}
const isHeld = (): boolean => (globalThis as Holding).goAhead !== undefined
const letGoAhead = (): void => (globalThis as Holding).goAhead!()

/** As a browser says it when somebody looks at another tab. Browsers under test never hide a page themselves. */
function setHidden(isHidden: boolean): void {
  Object.defineProperties(document, { hidden: { configurable: true, value: isHidden } })
  document.dispatchEvent(new Event("visibilitychange"))
}
const workers = (page: KernelPage): Promise<number> => page.tab.evaluate(countLocks, DISK_LOCK)
const untilWorkers = (page: KernelPage, wanted: number): Promise<void> =>
  untilObserved(async () => (await workers(page)) === wanted, `${wanted} Workers`)

interface Step {
  readonly script: string
  readonly wanted: string
}
/** Runs them one after the other, and answers what is wrong. */
async function prints(page: KernelPage, ...steps: readonly Step[]): Promise<string> {
  const wrong: string[] = []
  for (const { script, wanted } of steps) {
    const { out, err } = await page.sh(script)
    if (out + err !== wanted)
      wrong.push(`${script}: got ${JSON.stringify(out + err)}, not ${JSON.stringify(wanted)}`)
  }
  return wrong.join("\n")
}
const step = (script: string, wanted = ""): Step => ({ script, wanted })
/** Writes the numbers and compares them when all have been written. */
const numbers = (file: string): Step =>
  step(`seq 1 4000000 >${file}; cksum <${file}`, `${NUMBERS.sum}\n`)

const ZEROS = 20_000_000
/** The same with others, so that nobody takes the one file for the other. */
const zeros = (file: string): Step =>
  step(
    `head -c ${ZEROS} /dev/zero >${file}; tr -d '\\0' <${file} | wc -c; wc -c <${file}`,
    `0\n${ZEROS}\n`,
  )

interface MemoryCase {
  readonly name: string
  readonly options?: BootOptions
  work(page: KernelPage, script: Script): Promise<string>
}
/** Fills everything twice: what a removed file had is there for the next one. */
const fillsUp =
  (limit: number) =>
  async (page: KernelPage): Promise<string> => {
    const bytes = limit * PAGE
    const fill = `head -c ${bytes + 2 * LEEWAY} /dev/zero >a 2>/dev/null || echo full; wc -c <a; tail -c 1 a | wc -c; rm a`
    for (let round = 1; round <= 2; round++) {
      const { out } = await page.sh(fill)
      const [full, held, last] = out.split("\n")
      const isRight = full === "full" && Math.abs(Number(held) - bytes) < LEEWAY && last === "1"
      if (!isRight) return `round ${round}, ${bytes} bytes: ${out}`
    }
    return ""
  }
const SMALL_LIMIT = 20_480
const REST_LIMIT = 10_240

const STORM_SECONDS = 5
/** So many shells at once. The first Worker has them, and it never ends, so their commands are spread over the others. */
const STORM_SHELLS = 4
const SPREAD: BootOptions = { ...TIGHT, workers: 5, warm: 5, host: { spread: "stages" } }
/** Each writes more than the shared pages have room for. */
const STORM = [
  ["f=l$$; seq 1 400000 | cat >$f; cat $f | cksum; rm $f", "2852415605 2688895\n"],
  ["d=c$$; cp -r /tree $d & wait; find $d -type f | wc -l; rm -r $d", "40\n"],
] as const
/** The shared tables have 4,096 rows for files, and of the larger files each needs a page for the list of its pages. */
const MANY = [
  [50_000, 700],
  [10_000, 32_768],
] as const
const SLOW_MS = 400
const QUIET_MS = 1500
const STOPS = 12
const STOP_STEP_MS = 15
/** Longer than a new start takes. A lock that nobody gives back takes five seconds. */
const STOP_LIMIT_MS = 4000

const CASES: readonly MemoryCase[] = [
  {
    name: "small files start no Worker, and large ones start one",
    async work(page) {
      const small = await prints(page, step("seq 1 100000 >a; tail -n 1 a; rm a", "100000\n"))
      const before = await workers(page)
      const large = await prints(page, numbers("a"))
      const counts = `${before}, then ${await workers(page)}`
      return [small, large, counts === "0, then 1" ? "" : counts].filter(Boolean).join("\n")
    },
  },
  {
    name: "files have what the page allows",
    options: { memoryPlaces: SMALL_LIMIT },
    work: fillsUp(SMALL_LIMIT),
  },
  { name: "512 MB when the page says nothing", work: fillsUp(USUAL_PAGES) },
  {
    name: "what files had is there for the next ones, and they keep their contents",
    // Two such files don't fit.
    options: { memoryPlaces: REST_LIMIT },
    work: (page) =>
      prints(
        page,
        step("seq 1 5000 >small"),
        ...["a", "b", "c", "a", "b"].flatMap((name) => [numbers(name), step(`rm ${name}`)]),
        step("for i in 1 2 3 4 5 6; do seq 1 4000000 >c; done; cksum <c", `${NUMBERS.sum}\n`),
        step(": >c; tail -n 1 small", "5000\n"),
        numbers("d"),
      ),
  },
  {
    name: "many programs that write and read at once",
    options: { ...TIGHT, workers: 4, warm: 4 },
    work: (page) =>
      prints(
        page,
        step(
          // Each has a file for its sum, because one line may be several writes.
          "for i in 1 2 3 4; do (seq 1 4000000 >f$i; cksum <f$i >s$i) & done; wait; cat s?; rm s?",
          `${NUMBERS.sum}\n`.repeat(4),
        ),
        step("cat f1 f2 f3 f4 | wc -c; rm f?", `${4 * NUMBERS.bytes}\n`),
      ),
  },
  {
    name: "a program of 100 MB",
    async work(page) {
      await page.tab.evaluate(putLarge, [LARGE_BYTES, PROGRAMS_PUT] as const)
      const works = "./large fill a 10; ./large compare a 10"
      return prints(page, step(works, "10 pages, 0 wrong\n"), step(works, "10 pages, 0 wrong\n"))
    },
  },
  {
    name: "a mapped file that is larger than the shared pages",
    options: TIGHT,
    work: (page) =>
      prints(
        page,
        step("mapped fill a 5000; mapped compare a 5000", "5000 pages, 0 wrong\n"),
        step(
          "head -c 20000000 /dev/zero >b & mapped compare a 5000; wait; wc -c <b",
          "5000 pages, 0 wrong\n20000000\n",
        ),
      ),
  },
  {
    name: "a hidden page keeps its files, and its programs go on",
    options: TIGHT,
    async work(page) {
      await page.tab.evaluate(setHidden, true)
      const hidden = await prints(page, numbers("a"))
      const count = await workers(page)
      await Bun.sleep(QUIET_MS)
      const later = await prints(page, step("cksum <a", `${NUMBERS.sum}\n`), numbers("b"))
      await page.tab.evaluate(setHidden, false)
      const seen = await prints(page, step("cat a b | wc -c; rm a b", `${2 * NUMBERS.bytes}\n`))
      return [hidden, count === 1 ? "" : `${count} Workers`, later, seen].filter(Boolean).join("\n")
    },
  },
  {
    name: "two tabs of one site have files of their own, and neither waits for the other",
    options: TIGHT,
    async work(page) {
      const other = await page.another()
      try {
        await other.boot(TIGHT)
        const both = await Promise.all([
          prints(page, numbers("a")),
          prints(other, step("ls a 2>/dev/null || echo none", "none\n"), zeros("a")),
        ])
        const count = await workers(page)
        const after = await prints(page, step("cksum <a", `${NUMBERS.sum}\n`))
        return both
          .concat(count === 2 ? "" : `${count} Workers`, after)
          .filter(Boolean)
          .join("\n")
      } finally {
        await other.tab.page.close()
      }
    },
  },
  {
    name: "programs' Workers end while there are few pages",
    options: SPREAD,
    async work(page) {
      const plan = {
        seconds: STORM_SECONDS,
        mark: 0.3,
        restMs: 40,
        side: STORM_SHELLS,
        inside: 0,
        work: STORM,
      }
      const { failures } = await page.call<{ failures: readonly string[] }>("storm", plan)
      return failures.concat(await page.call<string[]>("pageAudit")).join("\n")
    },
  },
  {
    name: "without the Worker, what it had is lost, and nothing new can be written",
    options: TIGHT,
    async work(page) {
      const before = await prints(page, numbers("a"), step("echo kept >b"))
      await page.call("killDisk")
      const after = await prints(
        page,
        step("cksum <a 2>/dev/null || echo lost; cat b", "lost\nkept\n"),
        step("echo x 2>/dev/null >c || echo no more", "no more\n"),
      )
      return before + after
    },
  },
  ...MANY.map(([count, bytes]): MemoryCase => ({
    name: `${count} files of ${bytes} bytes`,
    work: (page) =>
      prints(
        page,
        step(`many-files make ${count} ${bytes}`, `${count} files, 0 wrong\n`),
        step(`many-files check ${count} ${bytes}`, `${count} files, 0 wrong\n`),
        step("rm -r d*; ls | wc -l", "0\n"),
      ),
  })),
  {
    // The page gives it 20 seconds.
    name: "a Worker that stays silent is replaced, and whoever needs it waits",
    options: TIGHT,
    async work(page) {
      await silenceFirst(page.tab, DISK_SCRIPT)
      const wrong = await prints(page, numbers("a"))
      return wrong || ((await page.tab.evaluate(isSilenced, undefined)) ? "" : "none was silent")
    },
  },
  {
    name: "a script that fails to load loses nothing, and is asked for again",
    options: TIGHT,
    async work(page, script) {
      script.failures = 1
      // A page without the Worker has room for 2 MB.
      const first = await page.sh("echo kept >b; head -c 20000000 /dev/zero >a; echo $?; rm a")
      const small = await prints(page, step("cat b; echo small >c; cat c", "kept\nsmall\n"))
      await untilObserved(() => Promise.resolve(script.failures < 0), "another question")
      const large = await prints(page, numbers("a"), step("cat b c", "kept\nsmall\n"))
      const isFull = first.out === "1\n" && first.err.includes("No space left on device")
      return [isFull ? "" : first.out + first.err, small, large].filter(Boolean).join("\n")
    },
  },
  {
    name: "a Worker touches nothing before the page lets it",
    options: TIGHT,
    async work(page) {
      await page.tab.evaluate(holdGoAhead, undefined)
      let isDone = false
      const writing = prints(page, numbers("a")).finally(() => (isDone = true))
      await untilObserved(() => page.tab.evaluate(isHeld, undefined), "a Worker that waits")
      await Bun.sleep(QUIET_MS)
      const early = isDone ? "it did not wait" : ""
      await page.tab.evaluate(letGoAhead, undefined)
      return [early, await writing].filter(Boolean).join("\n")
    },
  },
  {
    name: "a page that is given up while the Worker starts makes no other one",
    options: TIGHT,
    async work(page, script) {
      await page.tab.evaluate(countMade, undefined)
      const made = (): Promise<number> => page.tab.evaluate(readMade, undefined)
      script.ms = SLOW_MS
      await page.call("begin", "while :; do head -c 20000000 /dev/zero >a; done")
      await untilObserved(async () => (await made()) === 1, "a Worker that starts")
      await page.boot(TIGHT)
      script.ms = 0
      await Bun.sleep(QUIET_MS)
      const all = await made()
      return all === 1 ? "" : `${all} Workers`
    },
  },
  {
    name: "a page that ends takes the Worker with it, whatever that does",
    options: TIGHT,
    async work(page) {
      for (let restMs = 0; restMs < STOPS * STOP_STEP_MS; restMs += STOP_STEP_MS) {
        await page.call("begin", "while :; do head -c 20000000 /dev/zero >a; done")
        await Bun.sleep(restMs)
        const tookMs = await page.boot(TIGHT)
        if (tookMs > STOP_LIMIT_MS) return `${tookMs} ms after ${restMs} ms`
      }
      await untilWorkers(page, 0)
      return ""
    },
  },
]
async function memoryFiles(run: TestRun): Promise<void> {
  const chosen = run.choose(CASES)
  if (chosen.length === 0) return
  const script: Script = { ms: 0, failures: 0 }
  const page = await KernelPage.open(run, {
    async respond(path) {
      if (path !== DISK_SCRIPT) return undefined
      if (script.ms > 0) await Bun.sleep(script.ms)
      return script.failures-- > 0 ? new Response("", { status: 503 }) : undefined
    },
  })
  for (const { name, options = {}, work } of chosen) {
    const bootAndWork = async (): Promise<string> => {
      await page.boot(options)
      return work(page, script)
    }
    await page.test(name, bootAndWork, LIMIT_MS)
  }
}
const suite: Suite = {
  about: "How much the files of a page without a volume may have, and the Worker that keeps them",
  engines: PAGES,
  kernels: ONLY_NEW,
  usesNewLibrary: true,
  parts: ["all"],
  limitMs: 5 * MINUTE_MS,
  when: When.Change,
  site: () => Site.New,
  guests: () => kernelGuests(...USUAL).concat(MAPPED, LARGE, MANY_FILES),
  run: memoryFiles,
}
export default suite
