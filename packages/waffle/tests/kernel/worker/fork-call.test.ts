/** `fork_call`: a child begins in the entrance for threads, in a copy of its parent's memory. Its program is one that nobody has rewritten. */
import { afterEach, expect } from "bun:test"
import { engine } from "../../../kernel/worker/program.ts"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import type { ProgramEntry } from "../../../kernel/shared-memory/entry/program-entry.ts"
import { reservedFor } from "../../../kernel/worker/settled.ts"
import { wantedBy } from "../../../kernel/worker/shared-images.ts"
import { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import {
  Doing,
  Errno,
  NONE,
  P,
  ProcState,
  Signal,
  W,
  WORKER_BASE,
} from "../../../kernel/tables/layout.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { PROGRAM_MAX_MEMORY_PAGES as USUAL } from "../../../memory/shared-memory-limits.ts"
import { auditKernel } from "../audit/kernel.ts"
import { bootReleased } from "../check.ts"
import { HostSignals } from "../host-signals.ts"
import { tryCreateHost } from "../processes.ts"
import { testReleased } from "../program-tests.ts"
import { besideHost, sceneOf } from "../scene.ts"
import { ENV, run } from "./driver.ts"
import {
  childThat,
  childWithChild,
  childWithThread,
  claimsSignals,
  endsBySignal,
  keepsApart,
  keepsApartAlone,
  KEPT_APART,
  refusedBesideCopy,
  RETURNS,
  speaksBesideThread,
  TRAPS,
  WITH_CHILD,
  WENT_ON,
  withoutEntrance,
} from "./fork-callers.ts"
import { limitMemories } from "./fork-scene.ts"

const PROGRAM = "/work/forks"
/** More than one call asks the engine for. */
const REFUSALS = 3
/** The status of a program that a fault of its own has ended. */
const FAULT = 1
/** What one memory of the usual size takes of the page's limit. */
const ONE = reservedFor(USUAL)
const SHORT_MS = 20

const { doing } = engine
afterEach(() => void (engine.doing = doing))

/** Where a fork is when something else happens to its parent. */
enum Moment {
  Asks = "before it is asked",
  Allowed = "once it knows that it may",
  Holding = "while a thread of it still runs",
  Copied = "once the memory is copied",
  Begun = "once the child runs",
}
type Meanwhile = Partial<Record<Moment, (parent: Task, host: Watched) => void>>

/** What a program with shared mappings has for a fork. */
type Mapped = Pick<ProgramEntry, "outside">

/** Says at each moment of a fork where that is. */
class Watched extends SuspendHost {
  meanwhile: Meanwhile = {}
  signals!: HostSignals
  /** While it asks for a child, each program has this. */
  mapped: ((host: Watched) => Mapped) | undefined
  /** The memory of the parent. It stays as it was left. */
  memory: Uint8Array | undefined
  /** What a parent still has when it hears that there is no child. */
  readonly attempts: ReturnType<Watched["attemptOf"]>[] = []
  private parent: Task | undefined
  private hasAsked = false

  signalTo(p: Task, signal: Signal): void {
    this.signals.kill(this.kernel.proc(p.slot, P.Pid), signal)
  }

  protected override mayForkCall(p: Task): number {
    this.parent = p
    this.memory = p.image!.place.guest.all
    if (!this.hasAsked) this.meanwhile[Moment.Asks]?.(p, this)
    this.hasAsked = true
    const errno = super.mayForkCall(p)
    if (errno === 0) this.meanwhile[Moment.Allowed]?.(p, this)
    return errno
  }
  /** One of the others runs a bit longer, as it could in another Worker. */
  protected override *holdOthers(p: Task): Generator<undefined, void> {
    const other = Array.from(this.tasks.values()).find(
      ({ slot, home }) => home === p.home && slot !== p.slot,
    )
    if (other) this.kernel.changes.setRunning(other.slot, true)
    const holding = super.holdOthers(p)
    let next = holding.next()
    if (other) {
      expect(next.done).toBe(false)
      this.meanwhile[Moment.Holding]?.(p, this)
      setTimeout(() => this.standStill(other), SHORT_MS)
    }
    for (; !next.done; next = holding.next()) yield
  }
  protected override beginThread(...given: Parameters<SuspendHost["beginThread"]>) {
    const { parent } = this
    if (parent && given[0].home !== parent.home) this.meanwhile[Moment.Copied]?.(parent, this)
    return super.beginThread(...given)
  }
  override async forkCall(p: Task, record: number): Promise<number> {
    const { place } = p.image!
    if (this.mapped) Object.assign(place, { entry: this.mapped(this) })
    const answer = await super.forkCall(p, record)
    if (this.mapped) Object.assign(place, { entry: undefined })
    if (answer > 0) this.meanwhile[Moment.Begun]?.(p, this)
    else if (!this.calls.gone(p)) this.attempts.push(this.attemptOf(p))
    return answer
  }
  /** What there is of an attempt: the memory that is kept for it, and its processes. */
  private attemptOf({ slot }: Task) {
    const { kernel } = this
    const isChild = (_: unknown, row: number): boolean =>
      kernel.proc(row, P.State) !== ProcState.Free && kernel.proc(row, P.Parent) === slot
    const rows = Array.from({ length: kernel.at.processes }, isChild)
    return { kept: kernel.keptFor(slot), children: rows.filter(Boolean).length }
  }
}
const NOTHING = { kept: NONE, children: 0 }
/**
 * Two threads ask, and there is one memory. Another program keeps that until the second one asks. The first waits until the second
 * one copies, however late that is. The copy takes until the first has been refused, as it can when they are in two Workers.
 */
class TwoCallers extends SuspendHost {
  private other!: number
  private first: number | undefined
  private isCopying = false
  private hasRefused = false

  protected override mayForkCall(p: Task): number {
    if (this.first === undefined) this.keepLast(p)
    if (p.slot === this.first && !this.isCopying) {
      p.deadline = performance.now() + SHORT_MS
      return this.kernel.blockUntil(p.slot)
    }
    if (p.slot !== this.first) this.kernel.changes.giveUpMemory(this.other)
    const errno = super.mayForkCall(p)
    this.hasRefused ||= errno !== 0 && errno !== BLOCK
    return errno
  }
  private keepLast(p: Task): void {
    this.first = p.slot
    this.other = tryCreateHost(this.kernel)
    limitMemories(this.kernel, 2 * ONE)
    expect(this.shared.keep(this.other, wantedBy(p.image!.program))).toBeUndefined()
  }
  protected override *holdOthers(p: Task): Generator<undefined, void> {
    const { changes } = this.kernel
    yield* super.holdOthers(p)
    // A copy begins when the child has the memory. That is `other` until then.
    changes.passKept(p.home, this.other)
    this.isCopying = true
    while (!this.hasRefused) {
      // Without a fresh look at its wake word, a woken thread never waits again, and no timer gets a turn.
      this.kernel.blockUntil(p.slot)
      p.deadline = performance.now() + SHORT_MS
      yield
    }
    p.deadline = Infinity
    changes.passKept(this.other, p.home)
  }
}
async function runsOn(host: SuspendHost, program: Uint8Array) {
  const { root } = await sceneOf(host)
  root.put(PROGRAM, program, 0o755)
  let out = ""
  const { code, signal } = await run(host, {
    argv: [PROGRAM],
    env: ENV,
    cwd: "/work",
    stdout: (bytes) => void (out += new TextDecoder().decode(bytes)),
    stderr: () => {},
  })
  return { code, signal, out }
}
/** Runs one program on a kernel of its own, and looks at what it has left there. */
async function forks(
  program: Uint8Array,
  meanwhile: Meanwhile = {},
  memories?: number,
  mapped?: Watched["mapped"],
) {
  const host = (await bootReleased({ diagnostic: () => {}, Host: Watched })) as Watched
  // Signals come from another Worker.
  host.signals = new HostSignals((await besideHost(host, host.kernel.worker + 1)).kernel)
  host.meanwhile = meanwhile
  host.mapped = mapped
  if (memories !== undefined) limitMemories(host.kernel, memories * ONE)
  const end = await runsOn(host, program)
  const { kernel, attempts } = host
  expect(auditKernel(kernel)).toEqual([])
  expect(kernel.words[WORKER_BASE + kernel.worker * W.WORDS + W.Active]).toBe(0)
  for (const attempt of attempts) expect(attempt).toEqual(NOTHING)
  return { ...end, wentOn: host.memory?.[WENT_ON] ?? 0 }
}
const SPOKEN = { code: 0, signal: 0, out: "cp", wentOn: 1 }
const ends = (code: number) => ({ code, signal: 0, out: "", wentOn: 0 })

testReleased("a child has a copy of the memory, and what it writes stays there", async () => {
  expect(await forks(keepsApart)).toEqual(ends(KEPT_APART))
  expect(await forks(keepsApartAlone)).toEqual(ends(KEPT_APART))
})
testReleased("the memory is copied while the program is out of its shared mappings", async () => {
  const seen: string[] = []
  const entry = (): Mapped => ({
    async outside(p, work) {
      seen.push("out")
      await work(p)
      seen.push("in")
    },
  })
  const copied = (): void => void seen.push("copied")
  const end = await forks(keepsApart, { [Moment.Copied]: copied }, undefined, entry)
  expect(end).toEqual(ends(KEPT_APART))
  expect(seen).toEqual(["out", "copied", "in"])
})
testReleased("a parent that is killed before it is out of its mappings has no child", async () => {
  // The work is left out then.
  const entry = (host: Watched): Mapped => ({
    outside: async (p) => host.signalTo(p, Signal.KILL),
  })
  const end = await forks(speaksBesideThread, {}, undefined, entry)
  expect(end).toEqual({ code: 0, signal: Signal.KILL, out: "", wentOn: 0 })
})
testReleased("a child ends when its function returns or fails", async () => {
  expect(await forks(childThat(RETURNS))).toEqual(ends(0))
  expect(await forks(childThat(TRAPS))).toEqual(ends(FAULT))
})
testReleased("a child can have a child", async () => {
  expect(await forks(childWithChild)).toEqual(ends(WITH_CHILD))
})
testReleased("a child of a program that nobody vouches for gets no thread", async () => {
  expect(await forks(childWithThread)).toEqual(ends(Errno.AGAIN))
})
testReleased(
  "a program without an entrance for threads hears that there is no such call",
  async () => {
    expect(await forks(withoutEntrance)).toEqual(ends(Errno.NOSYS))
  },
)
testReleased("a thread that computes stands still for a copy and then goes on", async () => {
  expect(await forks(speaksBesideThread)).toEqual(SPOKEN)
})
testReleased("without room for a memory the parent hears it, and keeps nothing", async () => {
  expect(await forks(keepsApart, {}, 1)).toEqual(ends(Errno.NOMEM))
  expect(await forks(keepsApart, {}, 2)).toEqual(ends(KEPT_APART))
})
testReleased(
  "a thread that is refused doesn't run while the memory is copied for another",
  async () => {
    const host = await bootReleased({ diagnostic: () => {}, Host: TwoCallers })
    // The child would find there what the refused thread has written.
    const end = await runsOn(host, refusedBesideCopy)
    expect(end).toEqual({ code: 0, signal: 0, out: "" })
    expect(auditKernel(host.kernel)).toEqual([])
  },
)
testReleased("a parent waits for room when the engine may have some later", async () => {
  let refused = 0
  const refuse = (): void => {
    engine.doing = (what) => {
      if (what !== Doing.NewInstance || refused === REFUSALS) return doing(what)
      refused++
      throw new RangeError("Out of memory")
    }
  }
  expect(await forks(keepsApartAlone, { [Moment.Asks]: refuse })).toEqual(ends(KEPT_APART))
  expect(refused).toBe(REFUSALS)
})
testReleased(
  "when the engine has nothing for the copy the parent hears it, and keeps nothing",
  async () => {
    const refuse = (): void => {
      engine.doing = (what) => {
        if (what === Doing.NewInstance) throw new RangeError("Out of memory")
        return doing(what)
      }
    }
    expect(await forks(keepsApart, { [Moment.Allowed]: refuse })).toEqual(ends(Errno.NOMEM))
  },
)
testReleased("without room for a process the parent hears it, and keeps nothing", async () => {
  const fill = (_: Task, { kernel }: Watched): void => {
    while (tryCreateHost(kernel) >= 0);
  }
  expect(await forks(keepsApart, { [Moment.Allowed]: fill })).toEqual(ends(Errno.AGAIN))
})
testReleased(
  "a signal that comes meanwhile is for the child too when the whole group gets it",
  async () => {
    const forOne = (parent: Task, host: Watched): void => host.signalTo(parent, Signal.HUP)
    const forAll = ({ slot }: Task, { signals, kernel }: Watched): void =>
      void signals.killGroup(kernel.proc(slot, P.Group), Signal.HUP)
    expect(await forks(claimsSignals)).toEqual(ends(0))
    expect(await forks(claimsSignals, { [Moment.Allowed]: forOne })).toEqual(ends(Signal.HUP))
    expect(await forks(claimsSignals, { [Moment.Allowed]: forAll })).toEqual(ends(11 * Signal.HUP))
  },
)
testReleased("a parent that a signal is about to end gets no child", async () => {
  const end = (parent: Task, host: Watched): void => host.signalTo(parent, Signal.HUP)
  expect(await forks(endsBySignal, { [Moment.Allowed]: end })).toEqual(ends(Errno.AGAIN))
})
testReleased.each([
  [Moment.Allowed, "", 0],
  [Moment.Holding, "", 0],
  [Moment.Copied, "c", 0],
  // By then its call has ended, so it computes until the next one.
  [Moment.Begun, "c", 1],
])(
  "a parent that is killed %s ends, and only a child that is there goes on",
  async (moment, out, wentOn) => {
    const kill = (parent: Task, host: Watched): void => host.signalTo(parent, Signal.KILL)
    expect(await forks(speaksBesideThread, { [moment]: kill })).toEqual({
      code: 0,
      signal: Signal.KILL,
      out,
      wentOn,
    })
  },
)
testReleased.each([Moment.Allowed, Moment.Holding, Moment.Copied])(
  "a parent that is stopped %s goes on when it may again",
  async (moment) => {
    const wasStopped: boolean[] = []
    const stop = (parent: Task, host: Watched): void => {
      host.signalTo(parent, Signal.STOP)
      setTimeout(() => host.signalTo(parent, Signal.CONT), 2 * SHORT_MS)
    }
    const look = ({ slot }: Task, { kernel }: Watched): void =>
      void wasStopped.push(kernel.isStopped(slot))
    const meanwhile = { [moment]: stop, [Moment.Begun]: look }
    expect(await forks(speaksBesideThread, meanwhile)).toEqual(SPOKEN)
    expect(wasStopped).toEqual([false])
  },
)
