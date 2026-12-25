/** Programs that fault, overflow, grow and never stop, and what others notice of it. */
import { HEADER_BYTES, I32, Section, sections, u32 } from "../../../kernel/worker/wasm-code.ts"
import { kernelGuests, USUAL } from "../runner/kernel-guests.ts"
import { type BootOptions, KernelPage } from "../runner/kernel-page.ts"
import { When } from "../runner/names.ts"
import { Site } from "../runner/sites.ts"
import { PAGES, MINUTE_MS, ONLY_NEW, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"
import { build, call, constant, memoryAt, padded } from "../worker/module.ts"

const FOUR = { workers: 4, warm: 4 }
const TWO_WORKERS = "two Workers"
const WAYS: Readonly<Record<string, BootOptions>> = {
  one: { host: { spread: "none" } },
  usual: {},
  busy: { ...FOUR, host: { spread: "busy" } },
  /** As `busy`, but a busy program goes on to the end of its slice. */
  "busy-whole": { ...FOUR, host: { spread: "busy", wakeSliceMs: 4 } },
  /** What a program does to those of the other Worker. Its turns are so long that only its calls take the lock. */
  [TWO_WORKERS]: {
    workers: 2,
    warm: 2,
    host: { spread: "none", sliceMs: MINUTE_MS, sharedSliceMs: MINUTE_MS, wakeSliceMs: MINUTE_MS },
  },
}
const LIMIT_MS = 45_000
const INTERRUPT = 2
const INTERRUPTED = 130
/** What runs beside a shell that starts one short command after the other. */
const NEIGHBOURS = ["none", "spin", "calls", "stats", "reads"]
const RUNS = 30
/** Room for one program of so many pages, but not for two, and some for small ones. */
const LITTLE = { pages: 4096, spare: 512, small: 256 }
const HALF = 2000
/**
 * So many short rests of another program end at some time before one that asks in a loop is refused once more, and before one
 * that also starts programs or forks is. In a Worker that stops while it waits they are up to 2 and up to 6.
 */
const RESTS = 5
const MORE_RESTS = 10
/**
 * Whoever grows by this holds half as much again. There is room for that and for one saved copy of this size beside some shells,
 * but not for two copies.
 */
const THIRD = 1250
/** What a large program could have alone. A shell beside it is too much. */
const MOST = LITTLE.pages - LITTLE.spare
const KILLED = 137
/** The most that a program of this size has, which grows by half as much again, with some small ones and what a Worker keeps. */
const SIXTH = 600
const HELD_WITH_ONE = 1400
interface Insisting {
  /** What asks for more than there is room for, until somebody ends it, and what it says on each refusal. */
  readonly script: string
  readonly says: string
  /** So many of another program end meanwhile, see `RESTS`. */
  readonly rests: number
}
const MIB = [64, 1024]

interface Abused {
  readonly faults: readonly { right: boolean; script: string; out: string; err: string }[]
  readonly interrupts: Readonly<
    Record<string, { exit: { code: number; signal: number }; out: string; ms: number }>
  >
}
interface Neighbour {
  readonly runsMs: readonly number[]
}
async function faults(page: KernelPage): Promise<string> {
  const { faults: all, interrupts } = await page.call<Abused>("abuse")
  const wrong = all.filter(({ right }) => !right).map((fault) => JSON.stringify(fault))
  const alive = Object.entries(interrupts)
    .filter(([, { exit }]) => exit.signal !== INTERRUPT && exit.code !== INTERRUPTED)
    .map(([name, ended]) => `Ctrl-C and ${name}: ${JSON.stringify(ended)}`)
  return wrong.concat(alive).join("\n")
}
async function beside(page: KernelPage, guest: string): Promise<string | undefined> {
  const { runsMs } = await page.call<Neighbour>("neighbour", guest, RUNS)
  return runsMs.length === RUNS ? undefined : `only ${runsMs.length} of ${RUNS} commands ran`
}
/** Boots with `LITTLE` memory. */
async function bootLittle(page: KernelPage, way: string): Promise<void> {
  const { host, ...options } = WAYS[way]!
  await page.boot({ ...options, host: { ...host, memory: LITTLE } })
}
/** How many short rests of another program end, at most, between two lines that `file` gets. It stops at `enough`. */
async function restsBetween(page: KernelPage, file: string, enough: number): Promise<number> {
  const { out } = await page.sh(
    `until [ -s ${file} ]; do clear; done >/dev/null; memory rests ${file} ${enough}`,
  )
  return Number(out)
}
/** The one who asks begins where the shell does. Everybody else goes on, and a kill ends it. */
async function insists(
  page: KernelPage,
  way: string,
  { script, says, rests }: Insisting,
): Promise<string | undefined> {
  await bootLittle(page, way)
  // `long` has 200 MiB, and only a few bytes of that are anywhere.
  await page.sh(
    `${NEW}; cp x long; ${print(ends(MOST))} >x; dd if=/dev/null of=long bs=1M seek=200 count=0 2>/dev/null`,
  )
  const asking = page.sh(`echo $$ >pid; ${script}`)
  const rested = await restsBetween(page, "said", rests)
  const { out, err } = await page.sh("kill -9 $(cat pid); head -n 1 said")
  const { status } = await asking
  const wrong = await page.call<readonly string[]>("pageAudit")
  await page.boot(WAYS[way])
  const isRight = out === `${says}\n` && status === KILLED && rested >= rests
  if (isRight && wrong.length === 0) return undefined
  return JSON.stringify({ out, err, status, rested, wrong })
}
/** Asks again and again for a program that is larger than any may be. Small commands of others go on beside it, and a kill ends it. */
async function repeats(page: KernelPage, way: string, how: string): Promise<string | undefined> {
  await bootLittle(page, way)
  await page.sh(TOO_LARGE)
  const asking = page.sh(`echo $$ >pid; exec memory repeat 1 ./x ${how} >said`)
  const { out } = await page.sh("until [ -s said ]; do clear; done >/dev/null; cat said")
  for (let run = 0; run < RUNS; run++) await page.sh("clear >/dev/null")
  await page.sh("kill -9 $(cat pid)")
  const { status } = await asking
  const wrong = await page.call<readonly string[]>("pageAudit")
  await page.boot(WAYS[way])
  if (out === "Out of memory\n" && status === KILLED && wrong.length === 0) return undefined
  return JSON.stringify({ out, status, wrong })
}
/** Jobs in the background begin in Workers of their own, also right after somebody was refused. */
async function spreads(page: KernelPage, way: string): Promise<string | undefined> {
  await bootLittle(page, way)
  await page.sh(TOO_LARGE)
  const jobs = page.sh("./x 2>/dev/null; for i in 1 2 3; do guest spin & echo $!; done >pids; wait")
  const workers = await workersOf(page, JOBS)
  await page.sh("kill -9 $(cat pids)")
  await jobs
  await page.boot(WAYS[way])
  return workers.size === JOBS ? undefined : `they are in ${Array.from(workers).join(" and ")}`
}
/** In which Workers the processes in the file `pids` are, once each of so many has one of its own or that takes too long. */
async function workersOf(page: KernelPage, count: number): Promise<ReadonlySet<string>> {
  const end = performance.now() + MOST_WAIT_MS
  for (;;) {
    const { out } = await page.sh("cat pids")
    const where = await page.call<string>("whereabouts")
    const found = out.match(/\d+/g) ?? []
    const workers = new Set(
      found.map((pid) => new RegExp(`Pid ${pid},.*? Worker (-?\\d+)`).exec(where)?.[1] ?? "none"),
    )
    if (workers.size === count || performance.now() > end) return workers
    await Bun.sleep(LOOK_MS)
  }
}
/** The child of a signal handler has a memory of its own. Nothing is left of it, also when somebody was refused before. */
async function forksInHandler(page: KernelPage, way: string): Promise<string | undefined> {
  await bootLittle(page, way)
  await page.sh(TOO_LARGE)
  const staying = page.sh(`./x 2>/dev/null; exec memory stay ${SIXTH} >said`)
  const { out } = await page.sh("until [ -s said ]; do clear; done >/dev/null; cat said")
  const held = await page.call<number>("memoryHeld")
  await page.sh(">stop")
  const { status } = await staying
  const wrong = await page.call<readonly string[]>("pageAudit")
  await page.boot(WAYS[way])
  const isRight = out === "forked\n" && status === 0 && held < HELD_WITH_ONE
  return isRight && wrong.length === 0 ? undefined : JSON.stringify({ out, held, status, wrong })
}
/** Each of these forks leaves a parent without room, which ends by that. A shell and the last child go on. */
async function follows(page: KernelPage, way: string): Promise<string | undefined> {
  await bootLittle(page, way)
  const chain = page.sh(`memory chain ${THIRD} 2>/dev/null | cat >forks; tail -n 1 forks`)
  const rested = await restsBetween(page, "forks", MORE_RESTS)
  await page.sh(">stop")
  const { out } = await chain
  const wrong = await page.call<readonly string[]>("pageAudit")
  await page.boot(WAYS[way])
  if (out === "the last one\n" && rested >= MORE_RESTS && wrong.length === 0) return undefined
  return JSON.stringify({ out, rested, wrong })
}
const OTHER_WORKER = 1
const BROKEN = 1
const LONG_AFTER_MS = 500
const MOST_WAIT_MS = 15_000
const LOOK_MS = 20
const JOBS = 3
/** The call of a program breaks down with the lock. The program can't go on, and a shell in the first Worker gets the lock. */
async function besideBroken(page: KernelPage): Promise<string | undefined> {
  const ended = page.call<{ code: number }>("on", OTHER_WORKER, "brokenCall")
  await Promise.race([ended, Bun.sleep(LONG_AFTER_MS)])
  const shell = page.sh(": >beside && echo went on")
  const answer = await Promise.race([shell, Bun.sleep(MOST_WAIT_MS)])
  if (!answer) return "the shell still waits for the lock"
  if (answer.out !== "went on\n") return `the shell printed ${JSON.stringify(answer.out)}`
  const { code } = await ended
  return code === BROKEN ? undefined : `the program ended with ${code}`
}
/** Ends at once. */
const ends = (pages: number, data: readonly { at: number; bytes: Uint8Array }[] = []) =>
  build({
    imports: [{ module: "wasi_snapshot_preview1", name: "proc_exit", params: [I32], results: [] }],
    functions: [{ code: constant(0).concat(call(0)), export: "_start" }],
    pages,
    data,
  })
/** Too much for an instance to be kept: 100 MiB. */
const LARGE = ends(1600)
const print = (bytes: Uint8Array): string =>
  `printf '${Array.from(bytes, (byte) => `\\${byte.toString(8).padStart(3, "0")}`).join("")}'`
/** The image has no `chmod`, but a copy may run like what it was copied from. */
const NEW = "cp /usr/bin/clear x"
/** Makes `x`, which no program may be as large as beside a shell. */
const TOO_LARGE = `${NEW}; ${print(ends(MOST + 1))} >x`
const TEN = Array(10).fill("p").join(" ")
const INSISTS: Readonly<Record<string, Insisting>> = {
  "a fork": {
    script: `exec memory insist ${HALF} >said`,
    says: "Out of memory",
    rests: RESTS,
  },
  "a fork in a signal handler": {
    script: `exec memory handle ${HALF} >said`,
    says: "Out of memory",
    rests: RESTS,
  },
  "an exec": {
    script: `exec memory insist ${HALF} ./long >said`,
    says: "Out of memory",
    rests: RESTS,
  },
  "a program that is too large": {
    script: "while :; do ./x; done 2>said",
    says: "/usr/bin/dash: 1: ./x: Out of memory",
    rests: MORE_RESTS,
  },
}
/** 100,000 pieces of data, as many as engines allow. All are the same, so the shell can make ten times as many of them at once. */
function pieces(): string {
  const [all, one] = [100_000, 100].map((count) =>
    ends(1, Array(count).fill({ at: 8, bytes: new Uint8Array([1]) })),
  ) as [Uint8Array, Uint8Array]
  const { from } = sections(all).find(({ id }) => id === Section.DATA)!
  const start = from + u32(100_000).length
  const hundred = one.subarray(sections(one).find(({ id }) => id === Section.DATA)!.from + 1)
  return `${NEW}; ${print(hundred)} >p; for i in 1 2 3; do cat ${TEN} >q; mv q p; done; (${print(all.subarray(0, start))}; cat p) >x; rm p`
}
/** Each script and what it prints. No compiler makes such files. What the page counts for them must be what they need. */
const OUTSIDE: readonly (readonly [script: string, out: string])[] = [
  [`${NEW}; ${print(padded(LARGE, memoryAt(LARGE))!)} >x; ./x; ./x; echo $?`, "0\n"],
  [
    `${NEW}; ${print(LARGE.subarray(0, HEADER_BYTES))} >x; dd if=/dev/null of=x bs=1M seek=2048 count=0 2>/dev/null; ./x 2>&1; echo $?`,
    "/usr/bin/dash: 1: ./x: Out of memory\n126\n",
  ],
  [`${pieces()}; ./x; echo $?`, "0\n"],
]
async function outside(page: KernelPage): Promise<string> {
  const wrong: string[] = []
  for (const [script, out] of OUTSIDE) {
    const ran = await page.sh(`${script}; rm x`)
    if (ran.out !== out)
      wrong.push(`${script.slice(-60)} should print ${JSON.stringify(out)}: ${JSON.stringify(ran)}`)
  }
  // The Workers keep a few small instances. Whoever gives back more than it had takes the sum below zero.
  const held = await page.call<number>("memoryHeld")
  if (held < 0) wrong.push(`programs have ${held} pages`)
  return wrong.concat(await page.call<readonly string[]>("pageAudit")).join("\n")
}
async function afterwards(page: KernelPage): Promise<string> {
  const { out } = await page.sh("clear >/dev/null; echo alive")
  const { processes } = await page.call<{ processes: number }>("counts")
  const wrong = await page.call<readonly string[]>("pageAudit")
  return wrong
    .concat(
      out === "alive\n" ? [] : `the shell printed ${JSON.stringify(out)}`,
      processes === 0 ? [] : `${processes} processes are left`,
    )
    .join("\n")
}
async function abuse(run: TestRun): Promise<void> {
  const { part } = run.plan
  const usual: Readonly<Record<string, (page: KernelPage) => Promise<unknown>>> = {
    "faults and Ctrl-C": faults,
    ...Object.fromEntries(
      NEIGHBOURS.map((guest) => [`a shell beside ${guest}`, (page) => beside(page, guest)]),
    ),
    ...Object.fromEntries(
      MIB.map((mib) => [`a program that grows to ${mib} MiB`, (page) => page.call("grow", mib)]),
    ),
    ...Object.fromEntries(
      Object.entries(INSISTS).map(([what, insisting]) => [
        `a shell beside one that keeps asking for ${what}`,
        (page) => insists(page, part, insisting),
      ]),
    ),
    "a shell beside forks whose parents find no room": (page) => follows(page, part),
    "a shell beside a loop of refused execs": (page) => repeats(page, part, ""),
    "a shell beside a loop of refused spawns": (page) => repeats(page, part, "spawn"),
    "a fork in a signal handler leaves no memory behind": (page) => forksInHandler(page, part),
    ...(WAYS[part]!.workers === undefined
      ? {}
      : { "jobs keep their Workers after somebody was refused": (page) => spreads(page, part) }),
    "programs that no compiler made": outside,
  }
  const tests = {
    ...(part === TWO_WORKERS
      ? { "a shell beside a program whose call breaks down": besideBroken }
      : usual),
    "the kernel afterwards": afterwards,
  }
  const chosen = run.choose(
    Object.entries(tests).map(([name, work]) => ({ name: `${part}: ${name}`, work })),
  )
  if (chosen.length === 0) return
  const page = await KernelPage.open(run)
  await page.boot(WAYS[part])
  for (const { name, work } of chosen) {
    const answer = async (): Promise<string | undefined> => {
      const wrong = await work(page)
      return typeof wrong === "string" ? wrong : undefined
    }
    await page.test(name, answer, LIMIT_MS)
  }
}
const suite: Suite = {
  about: "Programs that fault, overflow, grow and never stop, and their neighbours",
  engines: PAGES,
  kernels: ONLY_NEW,
  usesNewLibrary: true,
  parts: Object.keys(WAYS),
  limitMs: 5 * MINUTE_MS,
  when: When.Change,
  site: () => Site.New,
  guests: () => kernelGuests(...USUAL),
  run: abuse,
}
export default suite
