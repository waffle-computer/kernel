/** Programs that fault, overflow, grow and never stop, and what others notice of it. */
import { NONE } from "../../../kernel/tables/layout.ts"
import type { MemoryLimits } from "../../../kernel/tables/process.ts"
import { HEADER_BYTES, I32, Section, sections, u32 } from "../../../kernel/worker/wasm-code.ts"
import { kernelGuests, USUAL } from "../runner/kernel-guests.ts"
import { type BootOptions, type Ended, KernelPage } from "../runner/kernel-page.ts"
import { When } from "../runner/names.ts"
import { Site } from "../runner/sites.ts"
import { PAGES, MINUTE_MS, ONLY_NEW, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"
import type { PassedOver } from "../worker/passed-over.ts"
import { build, call, constant, memoryAt, padded } from "../worker/module.ts"
import { afterwards } from "./afterwards.ts"
import { saidByAll } from "./all-workers.ts"
import { print } from "./script-cases.ts"

const FOUR = { workers: 4, warm: 4 }
const ONE = "one"
const WAYS: Readonly<Record<string, BootOptions>> = {
  /** Everything is in the Worker that is asked to start it. */
  [ONE]: { workers: 1, warm: 1, host: { spread: "none" } },
  usual: {},
  busy: { ...FOUR, host: { spread: "busy" } },
  /** As `busy`, but a busy program goes on to the end of its slice. */
  "busy-whole": { ...FOUR, host: { spread: "busy", wakeSliceMs: 4 } },
}
const LIMIT_MS = 45_000
/**
 * Beside a loop that asks without a rest, `RUNS` commands take 25 seconds, and close to three minutes on two processors that others
 * use too. Only what hangs takes six. The loop's own alarm rings two minutes after that.
 */
const LOOP_LIMIT_MS = 6 * MINUTE_MS
const INTERRUPT = 2
const INTERRUPTED = 130
/** What runs beside a shell that starts one short command after the other. */
const NEIGHBOURS = ["none", "spin", "calls", "stats", "reads"]
const RUNS = 30
/** Whoever has grown by so many pages keeps no instance for the next one, so each needs new memory. */
const NEVER_KEPT = 40
const LITTLE: MemoryLimits = { pages: 4096, spare: 512, small: 256, shared: 4096 }
/** More than half of all, so two programs that have grown by this never fit, also when nobody else has anything. */
const MORE_THAN_HALF = 2100
/** Whoever is refused has waited for 25 ms before. When its Worker stops for that, everybody else in there stands still too. */
const STANDSTILL_MS = 20
/**
 * So many short rests of another program end while a parent waits for three seconds. In a Worker that stops for that they are up
 * to 6.
 */
const RESTS = 10
/**
 * More than a third of all. A program that has grown by this and a saved copy of it fit beside some shells. A second copy never does,
 * also when the program got no more than it asked for.
 */
const THIRD = 1400
/** The shared memory that programs with threads have used is never given back, and has a little less. */
const SHARED = 64
/** What a large program could have beside that. A shell is too much then. */
const MOST = LITTLE.pages - LITTLE.spare - SHARED
const KILLED = 137
/** Between what one program that grows by this has, together with all that Workers keep, and what two of them have. */
const QUARTER = 900
const LESS_THAN_TWO = 2400
interface Insisting {
  /** What asks for more than there is room for, until somebody ends it, and what it says on each refusal. */
  readonly script: string
  readonly says: string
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
/** Waits until the file `said` has a line like `says`, and tells whether another program goes on before a further one. */
async function goesOn(page: KernelPage, says: string): Promise<string> {
  const length = says.length + 1
  const { out } = await page.sh(
    `until [ -s said ]; do clear; done >/dev/null; memory goes-on said ${length} ${STANDSTILL_MS}`,
  )
  return out.trim()
}
/** How many short rests of another program end, at most, between two lines that `file` gets. It stops at `enough`. */
async function restsBetween(page: KernelPage, file: string, enough: number): Promise<number> {
  const { out } = await page.sh(
    `until [ -s ${file} ]; do clear; done >/dev/null; memory rests ${file} ${enough}`,
  )
  return Number(out)
}
/** `long` has 200 MiB, and only a few bytes of that are anywhere. */
const LONG = "cp x long; dd if=/dev/null of=long bs=1M seek=200 count=0 2>/dev/null"
/** A child asks for room again and again in the memory of its parent, who has it back soon enough to end the child. */
async function outlasts(
  page: KernelPage,
  way: string,
  script: string,
): Promise<string | undefined> {
  await bootLittle(page, way)
  await page.sh(`${NEW}; ${LONG}`)
  const { out, err, status } = await page.sh(script)
  const wrong = await page.call<readonly string[]>("pageAudit")
  await page.boot(WAYS[way])
  if (out === "ended it\n" && wrong.length === 0) return undefined
  return JSON.stringify({ out, err, status, wrong })
}
/** The one who asks begins where the shell does. Everybody else goes on, and a kill ends it. */
async function insists(
  page: KernelPage,
  way: string,
  { script, says }: Insisting,
): Promise<string | undefined> {
  await bootLittle(page, way)
  await page.sh(`${NEW}; ${LONG}; ${print(ends(MOST))} >x`)
  const asking = page.sh(`echo $$ >pid; ${script}`)
  const neighbour = await goesOn(page, says)
  const { out, err } = await page.sh("kill -9 $(cat pid); head -n 1 said")
  const { status } = await asking
  const wrong = await page.call<readonly string[]>("pageAudit")
  await page.boot(WAYS[way])
  const isRight = out === `${says}\n` && status === KILLED && neighbour === "goes on"
  if (isRight && wrong.length === 0) return undefined
  return JSON.stringify({ out, err, status, neighbour, wrong })
}
/**
 * Asks again and again for a program that is larger than any may be. Small commands of others go on beside it, and a kill ends it.
 * It asks without a rest, so the page may not hear of each refusal.
 */
async function repeats(page: KernelPage, way: string, how: string): Promise<string | undefined> {
  await bootLittle(page, way)
  await page.sh(TOO_LARGE)
  const asking = page.sh(`echo $$ >pid; exec memory repeat 1 ./x ${how} >said`)
  const { out, err } = await page.sh("until [ -s said ]; do clear; done >/dev/null; cat said")
  const failed: Ended[] = []
  for (let run = 0; run < RUNS; run++) {
    const ended = await page.sh(`echo $(memory grow ${NEVER_KEPT})`)
    if (ended.out !== "zeros\n") failed.push(ended)
  }
  // Without a program that has to begin, so that the loop ends also when others get no memory.
  await page.sh("read pid <pid; kill -9 $pid")
  const { status } = await asking
  const told = (await saidByAll(page)).match(/no instance of/g)?.length
  const wrong = await page.call<readonly string[]>("pageAudit")
  await page.boot(WAYS[way])
  const isRight = out === "Out of memory\n" && status === KILLED && told === 1
  if (isRight && failed.length === 0 && wrong.length === 0) return undefined
  return JSON.stringify({ out, err, status, told, failed, wrong })
}
/**
 * Jobs in the background begin in Workers of their own, also right after somebody was refused. A job stays where it begins, and that
 * is beside its shell when no other Worker is free at that moment. So all Workers are free first, and until the jobs are there the
 * test starts nothing else. They are free again when the jobs are over.
 */
async function spreads(page: KernelPage, way: string): Promise<string | undefined> {
  await bootLittle(page, way)
  await page.sh(`${TOO_LARGE}; guest`)
  const wrong = await together(page, way)
  await page.boot(WAYS[way])
  return wrong
}
async function together(page: KernelPage, way: string): Promise<string | undefined> {
  const before = await stillTaken(page, way)
  if (before) return `before the jobs ${before}`
  await page.call("begin", "./x 2>/dev/null; for i in 1 2 3; do guest spin & echo $!; done; wait")
  const workers = await soon(
    () => workersOf(page),
    ({ size }) => size === JOBS,
  )
  const where = await page.call<string>("whereabouts")
  await page.sh(`kill -9 ${(await pidsOf(page)).join(" ")}`)
  if (workers.size !== JOBS) return `they are in ${Array.from(workers).join(" and ")}\n${where}`
  const after = await stillTaken(page, way)
  return after && `after the jobs ${after}`
}
/** Waits until every Worker is free to start `guest`, and tells how many are when that takes too long. */
async function stillTaken(page: KernelPage, way: string): Promise<string | undefined> {
  const { workers } = WAYS[way]!
  const free = await soon(
    () => page.call<number>("freeFor", "guest"),
    (count) => count === workers,
  )
  if (free === workers) return undefined
  return `only ${free} of ${workers} Workers are free\n${await page.call<string>("whereabouts")}`
}
/** What `look` finds once it `isRight`, or in the end. */
async function soon<T>(look: () => Promise<T>, isRight: (found: T) => boolean): Promise<T> {
  const end = performance.now() + MOST_WAIT_MS
  for (;;) {
    const found = await look()
    if (isRight(found) || performance.now() > end) return found
    await Bun.sleep(LOOK_MS)
  }
}
/** The numbers of the jobs that have begun. The page has what their shell prints, so no command is needed for that. */
const pidsOf = async (page: KernelPage): Promise<readonly string[]> =>
  (await page.call<string>("printed")).match(/\d+(?=\n)/g) ?? []
/** In which Workers they are. One that waits for a Worker or is over is in none. */
async function workersOf(page: KernelPage): Promise<ReadonlySet<number>> {
  const pids = await pidsOf(page)
  const workers = await Promise.all(pids.map((pid) => page.call<number>("workerOf", Number(pid))))
  return new Set(workers.filter((worker) => worker !== NONE))
}
/** The child of a signal handler has a memory of its own. Nothing is left of it, also when somebody was refused before. */
async function forksInHandler(page: KernelPage, way: string): Promise<string | undefined> {
  await bootLittle(page, way)
  await page.sh(TOO_LARGE)
  const staying = page.sh(`./x 2>/dev/null; exec memory stay ${QUARTER} >said`)
  const { out } = await page.sh("until [ -s said ]; do clear; done >/dev/null; cat said")
  const held = await page.call<number>("memoryHeld")
  await page.sh(">stop")
  const { status } = await staying
  const wrong = await page.call<readonly string[]>("pageAudit")
  await page.boot(WAYS[way])
  const isRight = out === "forked\n" && status === 0 && held < LESS_THAN_TWO
  return isRight && wrong.length === 0 ? undefined : JSON.stringify({ out, held, status, wrong })
}
/** Each of these forks leaves a parent without room, which ends by that. A shell and the last child go on. */
async function follows(page: KernelPage, way: string): Promise<string | undefined> {
  await bootLittle(page, way)
  const chain = page.sh(`memory chain ${THIRD} 2>/dev/null | cat >forks; tail -n 1 forks`)
  const rested = await restsBetween(page, "forks", RESTS)
  await page.sh(">stop")
  const { out } = await chain
  const wrong = await page.call<readonly string[]>("pageAudit")
  await page.boot(WAYS[way])
  if (out === "the last one\n" && rested >= RESTS && wrong.length === 0) return undefined
  return JSON.stringify({ out, rested, wrong })
}
const MOST_WAIT_MS = 15_000
const LOOK_MS = 20
const JOBS = 3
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
/** The image has no `chmod`, but a copy may run like what it was copied from. */
const NEW = "cp /usr/bin/clear x"
/** Makes `x`, which is larger than any program may be. */
const TOO_LARGE = `${NEW}; ${print(ends(LITTLE.pages))} >x`
const TEN = Array(10).fill("p").join(" ")
const INSISTS: Readonly<Record<string, Insisting>> = {
  "a fork": {
    script: `exec memory insist ${MORE_THAN_HALF} >said`,
    says: "Out of memory",
  },
  "a fork in a signal handler": {
    script: `exec memory handle ${MORE_THAN_HALF} >said`,
    says: "Out of memory",
  },
  "an exec": {
    script: `exec memory insist ${MORE_THAN_HALF} ./long >said`,
    says: "Out of memory",
  },
  "a program that is too large": {
    script: "while :; do ./x; done 2>said",
    says: "/usr/bin/dash: 1: ./x: Out of memory",
  },
}
/** There is room for a parent, its child and one more of so many pages, but not for a child of the child. */
const NAGS = 1060
/** Four of so many have room, but `long` never does. */
const HEIRS = 500
const OUTLASTS: Readonly<Record<string, string>> = {
  "keeps asking for a fork": `memory nags ${NAGS}`,
  "keeps asking for an exec": `memory nags ${HEIRS} ./long`,
  "has children that ask for an exec": `memory heirs ${HEIRS} ./long`,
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
/**
 * More programs that compute than one turn of their Worker has room for. They begin together, once all are there: a fork can come
 * late, and the first program could be through by then. Each says when it has come to a quarter of the way, and when it is through.
 * It says so into a pipe with room, because a program that opens a file can wait for it, and others would get on meanwhile.
 */
const CROWD = [1, 2, 3, 4, 5, 6, 7, 8]
const THROUGH = "through"
const COUNT = `{ until [ -e all ]; do clear; done >/dev/null; printf '${"\\n".repeat(CROWD.length)}'; } | (
for n in ${CROWD.join(" ")}; do (
read -r go; i=0; while [ $i -lt 40000 ]; do i=$((i+1)); [ $i -ne 10000 ] || echo $n; done; echo ${THROUGH}) <&3 & done 3<&0
: >all; wait; rm all) | cat`
async function crowd(page: KernelPage): Promise<string | undefined> {
  const { out, err } = await page.sh(COUNT)
  const lines = out.trim().split("\n")
  const gotOn = lines.slice(0, CROWD.length).toSorted()
  const wanted = CROWD.map(String).concat(CROWD.map(() => THROUGH))
  const isRight = gotOn.concat(lines.slice(CROWD.length)).join() === wanted.join()
  if (isRight) return undefined
  return `not all got on before the first was through: ${JSON.stringify({ out, err })}`
}
/**
 * Short commands beside many programs that never stop. A program that has waited, or has just begun, goes before those that have
 * used up a slice, but not in every turn: four of the many have a slice in one turn, and four of the others go on in the next one.
 * So `PER_TURN` slices may begin before the first four in the line of the others, and twice as many before the next four. This
 * asks only for the waits that are surely in that line, see `passed-over.ts`.
 *
 * It says nothing about how much the many get altogether. A short command that uses up a slice stands behind all of them.
 */
const MANY = 16
const PER_TURN = 4
const [LOOPS, COMMANDS_EACH] = [4, 100]
/**
 * Prints how far the many came meanwhile, how many loops ended well and how many commands wrote their line. Then the numbers of
 * processes: one that began after all commands, the loops, and the many. The kernel counts up, so the commands are between.
 */
const SHORT = `for n in $(seq ${MANY}); do (
i=0; while :; do i=$((i+1)); [ $((i%1000)) -ne 0 ] || echo >>on; done) & crowd="$crowd $!"; done
/usr/bin/echo >o; i=0; while [ $i -lt 20000 ]; do i=$((i+1)); done; from=$(wc -l <on)
for n in $(seq ${LOOPS}); do (
i=0; while [ $i -lt ${COMMANDS_EACH} ]; do /usr/bin/echo >>ran; i=$((i+1)); done) & loops="$loops $!"; done
ended=0; for loop in $loops; do wait $loop && ended=$((ended+1)); done; : & after=$!
to=$(wc -l <on); kill -9 $crowd; wait; echo $((to-from)) $ended $(wc -l <ran) $after $loops $crowd; rm on o ran`
async function shortBesideMany(page: KernelPage, run: TestRun): Promise<string | undefined> {
  const ended = await page.call<Ended & PassedOver>("passedOver", SHORT, PER_TURN)
  const { known, unsure, most, wrong, computed } = ended
  const numbers = ended.out.trim().split(" ").map(Number)
  const [lines, endedWell, commands, after = 0, ...others] = numbers
  const [loops, crowd] = [others.slice(0, LOOPS), others.slice(LOOPS)]
  const isCommand = (pid: number): boolean => pid > loops[0]! && pid < after && !loops.includes(pid)
  const short = known.filter(isCommand).length
  run.note(
    `${known.length} waits in a sure line, ${short} of them of short commands, and ${unsure} that are not sure. At most ${most.slices} slices before one with ${most.ahead} ahead, ${wrong.length} too late. The many came ${lines} lines further`,
  )
  const haveRun = endedWell === LOOPS && commands === LOOPS * COMMANDS_EACH
  const haveComputed = crowd.length === MANY && crowd.every((pid) => (computed[pid] ?? 0) > 0)
  const isRight = haveRun && haveComputed && short >= LOOPS && wrong.length === 0
  return isRight ? undefined : JSON.stringify(ended)
}
async function abuse(run: TestRun): Promise<void> {
  const { part } = run.plan
  const besideLoops: Readonly<Record<string, (page: KernelPage) => Promise<unknown>>> = {
    "a shell beside a loop of refused execs": (page) => repeats(page, part, ""),
    "a shell beside a loop of refused spawns": (page) => repeats(page, part, "spawn"),
  }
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
    ...Object.fromEntries(
      Object.entries(OUTLASTS).map(([what, script]) => [
        `the parent of one that ${what} without room`,
        (page) => outlasts(page, part, script),
      ]),
    ),
    "a shell beside forks whose parents find no room": (page) => follows(page, part),
    ...besideLoops,
    "a fork in a signal handler leaves no memory behind": (page) => forksInHandler(page, part),
    ...((WAYS[part]!.workers ?? 0) < JOBS
      ? {}
      : { "jobs keep their Workers after somebody was refused": (page) => spreads(page, part) }),
    "programs that no compiler made": outside,
    // With more Workers it would also be up to the computer.
    ...(part === ONE && {
      "many programs that compute": crowd,
      "programs that wait go before many that compute": (page) => shortBesideMany(page, run),
    }),
  }
  const tests = {
    ...usual,
    "the kernel afterwards": afterwards,
  }
  const chosen = run.choose(
    Object.entries(tests).map(([name, work]) => ({
      name: `${part}: ${name}`,
      work,
      limitMs: name in besideLoops ? LOOP_LIMIT_MS : LIMIT_MS,
    })),
  )
  if (chosen.length === 0) return
  const page = await KernelPage.open(run)
  await page.boot(WAYS[part])
  for (const { name, work, limitMs } of chosen) {
    const answer = async (): Promise<string | undefined> => {
      const wrong = await work(page)
      return typeof wrong === "string" ? wrong : undefined
    }
    await page.test(name, answer, limitMs)
  }
}
const suite: Suite = {
  about: "Programs that fault, overflow, grow and never stop, and their neighbours",
  engines: PAGES,
  kernels: ONLY_NEW,
  usesNewLibrary: true,
  parts: Object.keys(WAYS),
  /** Both loops may hang, and the other cases still run. */
  limitMs: 20 * MINUTE_MS,
  when: When.Change,
  site: () => Site.New,
  guests: () => kernelGuests(...USUAL),
  run: abuse,
}
export default suite
