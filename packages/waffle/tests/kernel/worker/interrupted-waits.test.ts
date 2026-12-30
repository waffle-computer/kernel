/**
 * Calls in Rust that a signal, a wake or another thread reaches while they wait, and what they do then. `../core/waiting.ts` and
 * `../core/page-names.ts` try most of that in a Worker that stops. Here is what they leave out, above all a stack that is put aside.
 */
import { afterAll, afterEach, expect, test } from "bun:test"
import { wrapped } from "../../../kernel/abi/gate.ts"
import { Jspi } from "../../../kernel/abi/placement.ts"
import { Clock, Signal, SignalMode } from "../../../kernel/abi/wire.ts"
import { Errno, Futex, P } from "../../../kernel/tables/layout.ts"
import { WaitResult } from "../../../kernel/tables/process.ts"
import { sharedNow, setShared, toShared } from "../../../store/clock.ts"
import { CheckedCore, TimedCore } from "../core/checked.ts"
import { EventProgram, inMs } from "../core/eventful-program.ts"
import { eventsOf } from "../core/eventful.ts"
import { isInRust } from "../core/files.ts"
import { Findings, isInRust as neededNoTypeScript } from "../core/findings.ts"
import { ELSEWHERE, Page, PATH, RAN, USR1 } from "../core/late-page.ts"
import { BUFFER, Program, threadsMemory } from "../core/program.ts"
import { makeFarApart } from "../core/programs.ts"
import { secondThread } from "../core/relatives.ts"
import { chooseForFile, testSteps } from "../scene.ts"

await chooseForFile(afterAll)

const testInRust = test.skipIf(!isInRust())
const testStepsInRust = isInRust() ? testSteps : test.skip
const [WAIT, STAT, READ, SLEEP] = [
  "__waffle_wait32",
  "path_filestat_ext",
  "fd_read",
  "clock_nanosleep",
] as const
type Hand = Program["h"]
/** A small system of its own. */
const newHand = (): Hand => new Page().h
/** What a program's dispatcher answers after a handler with `SA_RESTART`. */
const RAN_AND_RESTARTS = RAN | 2

/** Nobody has the lock, the tables are right, and TypeScript has made none of these calls. */
function expectWhole(h: Hand, ...calls: readonly string[]): void {
  const findings = new Findings()
  findings.isWhole(h)
  neededNoTypeScript(findings, h, ...calls)
  expect(findings.wrong).toEqual([])
}

/** A program whose stack is put aside when it waits. Its calls answer nothing themselves, and `result` has the promise. */
class Suspended extends Program {
  private made: Promise<number> | undefined
  constructor(h: Hand, pages?: number, shared?: WebAssembly.Memory) {
    super(h, pages, shared, true)
  }
  protected override call(
    module: string,
    name: string,
    ...args: readonly (number | bigint)[]
  ): undefined {
    const { place, h } = this
    place.seat.proc = h.task
    place.beside?.enter(h.task.slot)
    const signature = args.map((arg) => (typeof arg === "bigint" ? "I" : "i")).join("")
    const call = wrapped(signature, place.imports[module]![name]!, place.seat.broken)
    this.made = Jspi.promising(call)(...(args as readonly number[]))
  }
  result(call: () => unknown): Promise<number> {
    this.made = undefined
    call()
    if (!this.made) throw new Error("it has made no call")
    return this.made
  }
}
/** The same for either: what `call` answers when it is over. */
const resultOf = async (program: Program, call: () => number | undefined) =>
  program instanceof Suspended ? program.result(call) : call()

const PLACES = { parks: "a Worker that stops", suspends: "a stack that is put aside" } as const
type Place = (typeof PLACES)[keyof typeof PLACES]

/** The page brings names, and one that is put aside waits for them in the same way as the program that `Page` has. */
function callerOf(page: Page, place: Place): Program {
  if (place === PLACES.parks) return page.program
  const program = new Suspended(page.h)
  program.onPark = page.program.onPark
  return program
}
const brings = (page: Page): void => {
  page.put()
  page.answer(page.questions.at(-1)!)
}
/** The program has a handler for `signal` that answers `flags` and does `act`. Answers how often it ran. */
function handles(
  { world, task }: Hand,
  program: Program,
  signal: number,
  flags: number,
  act = (): void => {},
): () => number {
  let handled = 0
  world.by.setSignal(task, signal, SignalMode.HANDLE)
  const end = (taken: number | undefined): number => {
    if (taken !== signal) return 0
    handled++
    act()
    return flags
  }
  // The kernel remembers what the program takes here, and asks afterwards whether that signal was to end it.
  const claim = (): number | undefined => program.claimSignal()
  program.place.seat.dispatch =
    program instanceof Suspended ? async () => end(await program.result(claim)) : () => end(claim())
  return () => handled
}

// A wait for the page

/** What its handler does to a wait for the page depends on whether the signal asks the program to end. */
const ENDING = ["INT", "TERM", "HUP", "QUIT"] as const
const OTHERS = ["CHLD", "ALRM", "WINCH"] as const
/** Those that `page-names.ts` has with a Worker that stops. */
const KNOWN: ReadonlySet<string> = new Set(["INT", "HUP", "CHLD"])
interface Comes {
  readonly name: (typeof ENDING | typeof OTHERS)[number]
  readonly whenItRan: number
}
const signals = ENDING.map((name): Comes => ({ name, whenItRan: Errno.INTR })).concat(
  OTHERS.map((name) => ({ name, whenItRan: 0 })),
)
const pageWaits = Object.values(PLACES).flatMap((place) =>
  signals
    .filter(({ name }) => place === PLACES.suspends || !KNOWN.has(name))
    .map((signal) => ({ place, ...signal })),
)
testInRust.each(pageWaits)(
  "$place: a wait for the page and a handler of $name",
  async ({ place, name, whenItRan }) => {
    for (const [flags, answer] of [
      [RAN, whenItRan],
      [RAN_AND_RESTARTS, 0],
    ] as const) {
      const page = new Page()
      const program = callerOf(page, place)
      const { h } = page
      const handled = handles(h, program, Signal[name], flags)
      page.act = () => {
        if (page.waits > 1) return brings(page)
        h.world.signals.kill(h.task.pid, Signal[name])
      }
      expect(await resultOf(program, () => program.stat(PATH))).toBe(answer)
      expect(handled()).toBe(1)
      expect(page.waits).toBe(answer === 0 ? 2 : 1)
      expect(page.questions.length).toBe(1)
      expect(page.state).toBe(0)
      expectWhole(h, STAT)
    }
  },
)

testInRust(
  "a stack that is put aside: a program that was stopped in a wait for the page",
  async () => {
    for (const [name, flags, answer] of [
      ["INT", RAN, Errno.INTR],
      ["INT", RAN_AND_RESTARTS, 0],
      ["CHLD", RAN, 0],
    ] as const) {
      const page = new Page()
      const { h } = page
      const program = callerOf(page, PLACES.suspends)
      const handled = handles(h, program, Signal[name], flags)
      page.act = () => {
        if (page.waits > 1) return brings(page)
        h.world.signals.kill(h.task.pid, Signal.STOP)
        expect(h.world.kernel.isStopped(h.task.slot)).toBe(true)
        h.world.signals.kill(h.task.pid, Signal[name])
        h.world.signals.kill(h.task.pid, Signal.CONT)
      }
      expect(await resultOf(program, () => program.stat(PATH))).toBe(answer)
      expect(handled()).toBe(1)
      expect(page.waits).toBe(answer === 0 ? 2 : 1)
      expect(page.questions.length).toBe(1)
      expectWhole(h, STAT)
    }
  },
)

/** The page's rule is for one wait. After that a read is restarted when the handler says so, and a sleep never. */
const nextWaits = Object.values(PLACES).flatMap((place) =>
  [false, true].map((isPrompt) => ({
    place,
    isPrompt,
    when: isPrompt ? "answered before the call slept" : "brought a name",
  })),
)
testInRust.each(nextWaits)(
  "$place: the next wait has its own rule after the page $when",
  async ({ place, isPrompt }) => {
    const AN_HOUR_MS = 3_600_000
    for (const [what, flags, answer] of [
      [READ, RAN, Errno.INTR],
      [READ, RAN_AND_RESTARTS, 0],
      [SLEEP, RAN_AND_RESTARTS, -Errno.INTR],
    ] as const) {
      const page = new Page()
      const { h } = page
      const program = callerOf(page, place)
      if (isPrompt)
        page.hears((question) => {
          page.questions.push(question)
          brings(page)
        })
      else page.act = () => brings(page)
      expect(await resultOf(program, () => program.stat(PATH))).toBe(0)
      expect(page.questions.length).toBe(1)

      const other = new Program(h)
      expect(other.pipe()).toBe(0)
      const handled = handles(h, program, Signal.CHLD, flags)
      let waits = 0
      program.onPark = () => {
        waits++
        if (waits === 1) return void h.world.signals.kill(h.task.pid, Signal.CHLD)
        if (waits > 2) throw new Error("it waits again")
        other.list([BUFFER, 1])
        expect(other.write(1)).toBe(0)
      }
      program.list([BUFFER, 1])
      const calls = {
        [READ]: () => program.read(0),
        [SLEEP]: () => program.sleep(Clock.MONOTONIC, AN_HOUR_MS, true),
      }
      expect(await resultOf(program, calls[what])).toBe(answer)
      expect(handled()).toBe(1)
      expect(waits).toBe(answer === 0 ? 2 : 1)
      expectWhole(h, STAT, what)
    }
  },
)

// A wait for a word of the memory, on a stack that is put aside

const [OUTER, INNER] = [64, 128] as const
const ALL = 0xffff
/** The first thread waits, and the second one does everything else. */
function twoThreads() {
  const h = newHand()
  const memory = threadsMemory()
  const first = new Suspended(h, 1, memory)
  const second = new Program(h, 1, memory)
  second.by = secondThread(h)
  h.world.by.setSignal(h.task, Signal.INT, SignalMode.HANDLE)
  let handled = 0
  /** The first thread looks for its handler, takes the signal and does this. */
  const onSignal = (act: () => number | Promise<number>): void => {
    first.place.seat.dispatch = () => {
      handled++
      expect(h.world.signals.claimSignal(h.task.slot)).toBe(Signal.INT)
      return act()
    }
  }
  const send = (): void => void h.world.signals.kill(h.task.pid, Signal.INT)
  /** What happens each time that it sleeps. */
  const acts: (() => void)[] = []
  first.onPark = () => {
    const act = acts.shift()
    if (!act) throw new Error("it sleeps, and nobody would wake it")
    act()
  }
  const wait = (address: number, expected = 0): Promise<number> =>
    first.result(() => first.waitAt(address, expected))
  /** Each of these waits had one signal, and no wake is left of it that the next wait would take for its own. */
  const isOver = (): void => {
    expect(acts).toEqual([])
    expect(handled).toBe(1)
    expect(h.world.kernel.proc(h.task.slot, P.Waiters)).toBe(0)
    expect(h.world.kernel.proc(h.task.slot, P.Futex)).toBe(Futex.None)
    expectWhole(h, WAIT)
  }
  return { h, second, onSignal, send, acts, wait, isOver }
}

testInRust.each([
  ["sleeps until its own wake", false],
  ["sleeps until its own wake, also when the thread was woken before", true],
] as const)("the handler of a thread that is put aside %s", async (_, isWokenBefore) => {
  const { second, onSignal, send, acts, wait, isOver } = twoThreads()
  const inner: number[] = []
  onSignal(async () => {
    acts.push(() => {
      expect(second.wakeAt(OUTER, ALL)).toBe(0)
      expect(second.wakeAt(INNER, ALL)).toBe(1)
    })
    inner.push(await wait(INNER))
    return RAN
  })
  acts.push(() => {
    if (isWokenBefore) expect(second.wakeAt(OUTER, ALL)).toBe(1)
    send()
  })
  expect(await wait(OUTER)).toBe(WaitResult.Woken)
  expect(inner).toEqual([WaitResult.Woken])
  isOver()
})

testInRust(
  "the handler of a thread that is put aside doesn't sleep when its word has changed",
  async () => {
    const { onSignal, send, acts, wait, isOver } = twoThreads()
    const inner: number[] = []
    onSignal(async () => {
      inner.push(await wait(INNER, 1))
      return RAN
    })
    acts.push(send)
    expect(await wait(OUTER)).toBe(WaitResult.Woken)
    expect(inner).toEqual([WaitResult.Changed])
    isOver()
  },
)

testInRust(
  "a thread that is put aside keeps a wake that came before a signal whose handler doesn't run",
  async () => {
    const { second, onSignal, send, acts, wait, isOver } = twoThreads()
    // Another thread takes the signal first.
    onSignal(async () => 0)
    acts.push(() => {
      expect(second.wakeAt(OUTER, ALL)).toBe(1)
      send()
    })
    // Nobody wakes it a second time.
    expect(await wait(OUTER)).toBe(WaitResult.Woken)
    isOver()
  },
)

testInRust(
  "a thread that is put aside keeps a wake that comes while it leaves its wait for a handler",
  async () => {
    const { h, second, onSignal, send, acts, wait, isOver } = twoThreads()
    const core = h.world.kernel.core!
    const leave = core.endWaitAt
    onSignal(async () => 0)
    let woken = 0
    acts.push(() => {
      send()
      core.endWaitAt = (slot) => {
        core.endWaitAt = leave
        expect(slot).toBe(h.task.slot)
        woken = second.wakeAt(OUTER, ALL)
        return leave.call(core, slot)
      }
    })
    try {
      expect(await wait(OUTER)).toBe(WaitResult.Woken)
    } finally {
      core.endWaitAt = leave
    }
    expect(woken).toBe(1)
    isOver()
  },
)

// A call that has done some of its work

testInRust.each([
  ["another thread goes to another directory", false],
  // No later step waits, so the handler runs when the call is over.
  ["a signal comes whose handler goes to another directory", true],
] as const)("a truncate goes on with its file when %s after the first step", (_, isHandler) => {
  const [HERE, NAME, SIZE] = ["/open/here", "long", 3]
  const h = newHand()
  const { kernel, root, by, signals } = h.world
  if (!(kernel.core instanceof TimedCore)) throw new Error("no clock for the cut")
  for (const folder of [HERE, ELSEWHERE]) {
    root.mkdir(folder)
    makeFarApart(h, `${folder}/${NAME}`)
  }
  const program = new Program(h)
  const sizeIn = (folder: string): number | undefined => {
    expect(program.stat(`${folder}/${NAME}`)).toBe(0)
    return program.size
  }
  const long = sizeIn(ELSEWHERE)
  expect(sizeIn(HERE)).toBe(long)
  expect(by.chdir(h.task, HERE)).toBe(0)
  secondThread(h)
  const word = (which: number): number => kernel.proc(h.task.slot, which)
  const hasFile: boolean[] = []
  const goes = (): void => {
    hasFile.push(word(P.Cuts) !== 0)
    expect(by.chdir(h.task, ELSEWHERE)).toBe(0)
  }
  handles(h, program, USR1, RAN, goes)
  kernel.core.afterFirstStep(() => {
    expect(word(P.Cuts)).not.toBe(0)
    if (isHandler) signals.kill(h.task.pid, USR1)
    else goes()
  })
  expect(program.truncate(NAME, SIZE)).toBe(0)
  expect(hasFile).toEqual([!isHandler])
  expect([sizeIn(HERE), sizeIn(ELSEWHERE)]).toEqual([SIZE, long])
  // The path of the next call begins where the process is by now.
  expect(program.stat(NAME)).toBe(0)
  expect(program.size).toBe(long)
  expect([P.Uses, P.UsesToo, P.Cuts].map(word)).toEqual([0, 0, 0])
  expectWhole(h, "path_truncate")
})

// A timer with a period

const [PERIOD_MS, STEP_MS, PERIODS] = [5, 1, 4] as const
const NS_PER_MS = 1e6
const began = toShared(0)
afterEach(() => setShared(began))

function ticking(): { readonly h: Hand; readonly program: EventProgram; readonly timer: number } {
  const h = newHand()
  eventsOf(h.world)
  const program = new EventProgram(h)
  return { h, program, timer: program.timerfd(Clock.MONOTONIC)! }
}
const leftOf = (program: EventProgram, timer: number): number => {
  expect(program.look(timer)).toBe(0)
  return Number(program.times.first) / NS_PER_MS
}

testInRust("a timer with a period never has more left than that, however often it was due", () => {
  const { h, program, timer } = ticking()
  const earliest = sharedNow()
  expect(program.setTime(timer, inMs(PERIOD_MS, PERIOD_MS))).toBe(0)
  const latest = sharedNow()
  for (let look = 1; look <= PERIODS * PERIOD_MS; look++) {
    setShared(began + look * STEP_MS)
    const left = leftOf(program, timer)
    expect(left).toBeGreaterThan(0)
    expect(left).toBeLessThanOrEqual(PERIOD_MS)
  }
  const least = Math.floor((sharedNow() - latest) / PERIOD_MS)
  const count = Number(program.take(timer))
  expect(count).toBeGreaterThanOrEqual(least)
  expect(count).toBeLessThanOrEqual(Math.floor((sharedNow() - earliest) / PERIOD_MS))
  expectWhole(h, "timerfd_gettime", "timerfd_settime")
})

testStepsInRust(
  "a timer that is looked at in the moment when it is due has a whole period left",
  () => {
    const { h, program, timer } = ticking()
    const { core } = h.world.kernel
    if (!(core instanceof CheckedCore)) throw new Error("nobody can set the clock of this core")
    let now = Math.ceil(sharedNow())
    core.readMoment = () => now
    expect(program.setTime(timer, inMs(PERIOD_MS, PERIOD_MS))).toBe(0)
    const seen: number[] = []
    const wanted: number[] = []
    for (let look = 1; look <= PERIODS * PERIOD_MS; look++) {
      now += STEP_MS
      seen.push(leftOf(program, timer))
      wanted.push(PERIOD_MS - ((look * STEP_MS) % PERIOD_MS))
    }
    expect(seen).toEqual(wanted)
    expect(program.take(timer)).toBe(BigInt(PERIODS))
    // Nobody looked for several periods, and the last of them ends now.
    now += PERIODS * PERIOD_MS
    expect(leftOf(program, timer)).toBe(PERIOD_MS)
    expect(program.take(timer)).toBe(BigInt(PERIODS))
    expectWhole(h, "timerfd_gettime", "timerfd_settime")
  },
)
