/**
 * Signals that come while a process is inside `fork`: in the part that no signal may cut short, before its child is there. On Linux
 * a signal to the whole group reaches the child then as if it had come after the `fork`, and one that ends the parent leaves no child.
 * In a process of its own: `LAB_CORE=rust bun packages/waffle/tests/kernel/core/fork-signals.ts [CASE...]`.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { SignalMode } from "../../../kernel/abi/wire.ts"
import { makeTask, type Task } from "../../../kernel/worker/task/task.ts"
import { Errno, P, Signal } from "../../../kernel/tables/layout.ts"
import { type ChildStart, MaskChange } from "../../../kernel/tables/process.ts"
import { endProcess, setProcessWord } from "../processes.ts"
import { OTHER, stopClock } from "../world.ts"
import { Core, coreNamed } from "./builds.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, runCases, turned } from "./findings.ts"
import { kill, killGroup, setpgid } from "./programs.ts"
import { childOf, NEXT, secondThread, START } from "./relatives.ts"
import { chooseCore } from "./version.ts"

const EVERYBODY = -1
/** The child leads it. */
const OWN_GROUP = 0
const STOPS = [Signal.STOP, Signal.TSTP] as const
/** Signals that the kernel has no rule for. */
const Other = { USR1: 10, USR2: 12, TERM: 15 } as const
const OVER = 0
/** Signals in a mask of the tables. */
const maskOf = (...signals: readonly number[]): number =>
  signals.reduce((mask, one) => mask | (1 << one), 0)
/** What a process has of signals. What isn't named is nothing. */
interface Seen {
  readonly endsBy?: number
  readonly stoppedBy?: number
  readonly waiting?: readonly number[]
}

/** A process that leads a group and forks. Whoever sends the signals is its parent, in another group. */
class Forking {
  readonly h = new Hand(false)
  readonly parent: Task
  constructor(readonly f: Findings) {
    this.parent = this.leader()
  }
  leader(): Task {
    const one = childOf(this.h, this.h.task)
    this.moves(one, one)
    return one
  }
  moves({ pid }: Task, { pid: group }: Task): void {
    this.f.equal("setpgid", setpgid(this.h, pid, group), 0)
  }
  handles(...signals: readonly number[]): this {
    return this.treats(SignalMode.HANDLE, signals)
  }
  ignores(...signals: readonly number[]): this {
    return this.treats(SignalMode.IGNORE, signals)
  }
  holdsBack(...signals: readonly number[]): this {
    this.masks(this.parent, MaskChange.Block, signals)
    return this
  }
  lets(task: Task, ...signals: readonly number[]): void {
    this.masks(task, MaskChange.Unblock, signals)
  }
  begins(task = this.parent): void {
    this.h.world.signals.critical(task.slot, true)
  }
  leaves(...tasks: readonly Task[]): void {
    for (const { slot } of tasks) this.h.world.signals.critical(slot, false)
  }
  /** Each of these for the group of the parent. */
  tells(...signals: readonly number[]): void {
    for (const one of signals)
      this.f.equal(`signal ${one} to the group`, killGroup(this.h, this.parent.pid, one), 0)
  }
  tellsAlone(signal: number): void {
    this.f.equal(`signal ${signal} to the parent`, kill(this.h, this.parent.pid, signal), 0)
  }
  forks(by = this.parent): Task {
    return this.born(this.h.world.processes.tryFork(by.slot))
  }
  spawns(start: Partial<ChildStart> = {}): Task {
    return this.born(this.h.world.processes.trySpawn(this.parent.slot, start))
  }
  isRefused(): void {
    const answer = this.h.world.processes.tryFork(this.parent.slot)
    this.f.equal("fork", answer, -Errno.AGAIN)
  }
  /** The whole of a `fork` with these signals in it. */
  forksUnder(...signals: readonly number[]): Task {
    this.begins()
    this.tells(...signals)
    const child = this.forks()
    this.leaves(this.parent, child)
    return child
  }
  has(who: string, { slot }: Task, { endsBy, stoppedBy, waiting = [] }: Seen): void {
    const { f, h } = this
    const word = (field: P): number => h.world.kernel.proc(slot, field)
    f.equal(`what ends the ${who}`, word(P.Kill), endsBy ?? 0)
    f.equal(`what has stopped the ${who}`, word(P.Stopped), stoppedBy ?? 0)
    // The core in TypeScript keeps it for the only thread.
    f.equal(`what waits for the ${who}`, word(P.Shared) | word(P.Pending), maskOf(...waiting))
  }
  /** Which handlers run in it, one after the other. */
  runs(who: string, { slot }: Task, ...signals: readonly number[]): void {
    const ran = Array.from({ length: signals.length + 1 }, () =>
      this.h.world.signals.claimSignal(slot),
    )
    this.f.equal(`the handlers of the ${who}`, ran.join(), signals.concat(0).join())
  }
  /** Nothing is left for a later child. */
  remembersNothing(who: string, { slot }: Task): void {
    this.f.equal(`what the ${who} keeps`, this.h.world.kernel.proc(slot, P.Meanwhile), 0)
  }
  isWhole(): void {
    this.f.isWhole(this.h)
  }
  private born(slot: number): Task {
    if (slot < 0) throw new Error(`no child: ${slot}`)
    return makeTask(slot, this.h.world.kernel.proc(slot, P.Pid))
  }
  private treats(mode: SignalMode, signals: readonly number[]): this {
    for (const one of signals) this.h.world.by.setSignal(this.parent, one, mode)
    return this
  }
  private masks({ slot }: Task, how: MaskChange, signals: readonly number[]): void {
    this.h.world.signals.changeMask(slot, how, maskOf(...signals))
  }
}

/** The core in TypeScript is wrong here, and nobody repairs it any more. */
const missed: Cases = {
  "a signal that ends the group leaves no child"(f) {
    const p = new Forking(f)
    p.begins()
    p.tells(Other.TERM)
    p.isRefused()
    p.leaves(p.parent)
    p.has("parent", p.parent, { endsBy: Other.TERM })
    p.remembersNothing("parent", p.parent)
    p.isWhole()
  },
  "a signal that ends the parent alone leaves no child"(f) {
    const p = new Forking(f)
    p.begins()
    p.tellsAlone(Other.TERM)
    p.isRefused()
    p.leaves(p.parent)
    p.has("parent", p.parent, { endsBy: Other.TERM })
    p.isWhole()
  },
  "handlers run once in the parent and once in the child"(f) {
    const p = new Forking(f).handles(Other.USR1, Other.TERM)
    const child = p.forksUnder(Other.TERM, Other.USR1, Other.TERM)
    for (const [who, task] of [
      ["parent", p.parent],
      ["child", child],
    ] as const) {
      p.runs(who, task, Other.USR1, Other.TERM)
      p.has(who, task, {})
      p.remembersNothing(who, task)
    }
    p.isWhole()
  },
  "what the parent holds back waits in the child too"(f) {
    const p = new Forking(f).holdsBack(Other.TERM)
    const child = p.forksUnder(Other.TERM)
    p.has("child", child, { waiting: [Other.TERM] })
    p.lets(child, Other.TERM)
    p.has("child afterwards", child, { endsBy: Other.TERM })
    p.has("parent", p.parent, { waiting: [Other.TERM] })
    p.isWhole()
  },
  "what the parent ignores and holds back waits in the child too"(f) {
    const p = new Forking(f).ignores(Other.USR1).holdsBack(Other.USR1)
    const child = p.forksUnder(Other.USR1)
    p.has("child", child, { waiting: [Other.USR1] })
    p.has("parent", p.parent, { waiting: [Other.USR1] })
    p.isWhole()
  },
  "a stop holds both, and both go on"(f) {
    for (const stop of [Signal.STOP, Signal.TSTP]) {
      const p = new Forking(f)
      const child = p.forksUnder(stop)
      p.has("child", child, { stoppedBy: stop })
      p.has("parent", p.parent, { stoppedBy: stop })
      p.tells(Signal.CONT)
      p.has("child afterwards", child, {})
      p.has("parent afterwards", p.parent, {})
      p.isWhole()
    }
  },
  "of a stop and SIGCONT the later one counts for the child"(f) {
    const p = new Forking(f).handles(Signal.CONT)
    const goesOn = p.forksUnder(Signal.STOP, Signal.CONT)
    p.has("child", goesOn, { waiting: [Signal.CONT] })
    p.runs("child", goesOn, Signal.CONT)
    p.runs("parent", p.parent, Signal.CONT)
    const stops = p.forksUnder(Signal.CONT, Signal.STOP)
    p.has("second child", stops, { stoppedBy: Signal.STOP })
    p.has("parent", p.parent, { stoppedBy: Signal.STOP })
    p.isWhole()
  },
  "a child of a parent that has just been stopped is stopped too"(f) {
    const p = new Forking(f)
    p.tells(Signal.STOP)
    const spawned = p.spawns()
    const forked = p.forksUnder()
    p.has("child of posix_spawn", spawned, { stoppedBy: Signal.STOP })
    p.has("child", forked, { stoppedBy: Signal.STOP })
    p.tells(Signal.CONT)
    p.tellsAlone(Signal.STOP)
    p.has("child of a parent that was stopped alone", p.forksUnder(), {})
    p.isWhole()
  },
  "a child of posix_spawn stays in the stopped group that it is told to be in"(f) {
    const p = new Forking(f)
    p.tells(Signal.STOP)
    const child = p.spawns({ group: p.parent.pid })
    p.has("child", child, { stoppedBy: Signal.STOP })
    p.tells(Signal.CONT)
    p.has("child afterwards", child, {})
    p.isWhole()
  },
  "a signal for everybody reaches the child"(f) {
    const p = new Forking(f).handles(Other.TERM)
    p.h.world.programs.beFirst(p.h.world.tasks[0]!.slot)
    p.begins()
    f.equal("the signal", kill(p.h, EVERYBODY, Other.TERM), 0)
    const child = p.forks()
    p.leaves(p.parent, child)
    p.runs("child", child, Other.TERM)
    p.runs("parent", p.parent, Other.TERM)
    p.isWhole()
  },
  "a child of a parent that changes its group has what either group got"(f) {
    const p = new Forking(f).handles(Other.USR1, Other.USR2)
    const other = p.leader()
    p.h.world.by.setSignal(other, Other.USR2, SignalMode.IGNORE)
    p.begins()
    p.tells(Other.USR1)
    p.moves(p.parent, other)
    f.equal("to the new group", killGroup(p.h, other.pid, Other.USR2), 0)
    const child = p.forks()
    p.leaves(p.parent, child)
    f.equal("the group of the child", p.h.world.kernel.proc(child.slot, P.Group), other.pid)
    p.runs("child", child, Other.USR1, Other.USR2)
    p.isWhole()
  },
  "the child of one thread gets what another thread has handled"(f) {
    const p = new Forking(f).handles(Other.USR1)
    const second = secondThread(p.h, p.parent)
    p.begins(second)
    p.tells(Other.USR1)
    p.runs("first thread", p.parent, Other.USR1)
    const child = p.forks(second)
    p.leaves(second, child)
    p.runs("child", child, Other.USR1)
    p.remembersNothing("second thread", second)
    p.isWhole()
  },
  "what comes right before that part begins is for the child too"(f) {
    const p = new Forking(f).handles(Other.USR1)
    p.tells(Other.USR1)
    const child = p.forksUnder()
    p.runs("child", child, Other.USR1)
    p.runs("parent", p.parent, Other.USR1)
    p.isWhole()
  },
  "a part within that part changes nothing"(f) {
    const p = new Forking(f).handles(Other.USR1).holdsBack(Other.USR2)
    p.begins()
    p.tells(Other.USR1, Other.USR2)
    p.begins()
    p.leaves(p.parent)
    const child = p.forks()
    p.leaves(p.parent, child)
    p.has("child", child, { waiting: [Other.USR1, Other.USR2] })
    p.isWhole()
  },
  "a child of posix_spawn gets it with its own handlers and mask"(f) {
    const p = new Forking(f).handles(Other.TERM)
    p.begins()
    p.tells(Other.TERM)
    const [ends, holds] = [
      p.spawns({ defaults: maskOf(Other.TERM) }),
      p.spawns({ defaults: maskOf(Other.TERM), mask: maskOf(Other.TERM) }),
    ]
    p.leaves(p.parent)
    p.has("child", ends, { endsBy: Other.TERM })
    p.has("child that holds it back", holds, { waiting: [Other.TERM] })
    p.isWhole()
  },
}

/** What was right before, and has to stay so. */
const same: Cases = {
  "SIGKILL leaves no child"(f) {
    const p = new Forking(f)
    p.begins()
    p.tells(Signal.KILL)
    p.isRefused()
    p.has("parent", p.parent, { endsBy: Signal.KILL })
    p.isWhole()
  },
  "what the parent ignores is not for the child"(f) {
    const p = new Forking(f).ignores(Other.TERM)
    const child = p.forksUnder(Other.TERM, Signal.WINCH, Signal.CONT)
    p.has("child", child, {})
    p.has("parent", p.parent, {})
    p.isWhole()
  },
  "what the parent has held back since before is not for the child"(f) {
    const p = new Forking(f).handles(Other.USR1).holdsBack(Other.USR1)
    p.tells(Other.USR1)
    const child = p.forksUnder()
    p.has("child", child, {})
    p.has("parent", p.parent, { waiting: [Other.USR1] })
    p.isWhole()
  },
  "what comes for the parent alone is not for the child"(f) {
    const p = new Forking(f).handles(Other.TERM)
    // The group got the same one earlier, and its handler has run.
    p.tells(Other.TERM)
    p.runs("parent", p.parent, Other.TERM)
    p.tellsAlone(Other.TERM)
    p.begins()
    p.tellsAlone(Other.TERM)
    const child = p.forks()
    p.leaves(p.parent, child)
    p.has("child", child, {})
    p.runs("parent", p.parent, Other.TERM)
    p.isWhole()
  },
  "SIGCONT takes back a stop for the child too"(f) {
    // Linux leaves the child stopped here, when nobody handles SIGCONT: it forgets the stop only where SIGCONT is sent on.
    const p = new Forking(f)
    const child = p.forksUnder(Signal.STOP, Signal.TSTP, Signal.CONT)
    p.has("child", child, {})
    p.has("parent", p.parent, {})
    p.isWhole()
  },
  "a signal once the child is there comes to each once"(f) {
    const p = new Forking(f).handles(Other.USR1)
    p.begins()
    const child = p.forks()
    p.tells(Other.USR1)
    const second = p.forks()
    p.leaves(p.parent, child)
    p.runs("child", child, Other.USR1)
    p.runs("parent", p.parent, Other.USR1)
    p.remembersNothing("child", child)
    f.equal("the second child is another one", second.slot === child.slot, false)
    p.isWhole()
  },
  "a later child gets nothing of an earlier fork"(f) {
    const p = new Forking(f).handles(Other.USR1)
    // Once with a child, and once without.
    p.forksUnder(Other.USR1)
    p.remembersNothing("parent", p.parent)
    p.runs("parent", p.parent, Other.USR1)
    p.begins()
    p.tells(Other.USR1)
    p.leaves(p.parent)
    p.remembersNothing("parent without a child", p.parent)
    p.runs("parent", p.parent, Other.USR1)
    p.has("later child", p.forksUnder(), {})
    p.isWhole()
  },
  "a child of posix_spawn gets nothing that came before the call"(f) {
    const p = new Forking(f).handles(Other.USR1)
    p.tells(Other.USR1)
    p.has("child", p.spawns(), {})
    p.runs("parent", p.parent, Other.USR1)
    p.isWhole()
  },
  // SIGCONT comes only to the group that was stopped.
  "a child of posix_spawn that begins a group is not stopped with the old one"(f) {
    for (const stop of STOPS) isApart(f, stop, () => ({ group: OWN_GROUP }))
  },
  "a child of posix_spawn that begins a session is not stopped with the old group"(f) {
    for (const stop of STOPS) isApart(f, stop, () => ({ beginsSession: true }))
  },
  "a child of posix_spawn that joins another group is not stopped with the old one"(f) {
    for (const stop of STOPS) isApart(f, stop, (p) => ({ group: p.leader().pid }))
  },
  "a stop in the part that nothing cuts short is not for a child in another group"(f) {
    for (const start of [{ group: OWN_GROUP }, { beginsSession: true }]) {
      const p = new Forking(f)
      p.begins()
      p.tells(Signal.STOP)
      const child = p.spawns(start)
      p.leaves(p.parent)
      p.has("child", child, {})
      p.has("parent", p.parent, { stoppedBy: Signal.STOP })
      p.isWhole()
    }
  },
  "the next program of a process begins with nothing for a child"(f) {
    const p = new Forking(f).holdsBack(Other.USR1)
    p.begins()
    p.tells(Other.USR1)
    const { kernel, programs } = p.h.world
    programs.replace(p.parent.slot, START, NEXT)
    endProcess(kernel, p.parent.slot, kernel.exitOf(p.parent.slot))
    p.remembersNothing("next program", p.parent)
    p.has("next program", p.parent, { waiting: [Other.USR1] })
    p.has("its child", p.forksUnder(), {})
    p.isWhole()
  },
  "the next process in a row begins with nothing for a child"(f) {
    const p = new Forking(f).handles(Other.USR1)
    p.begins()
    p.tells(Other.USR1)
    endProcess(p.h.world.kernel, p.parent.slot, OVER)
    p.h.world.processes.collect(p.h.task.slot, p.parent.pid)
    followsIn(p)
  },
  async "nothing is left of a process whose Worker is lost in a fork"(f) {
    const p = new Forking(f).handles(Other.USR1)
    const { kernel, processes } = p.h.world
    setProcessWord(kernel, p.parent.slot, P.Worker, OTHER)
    p.begins()
    p.tells(Other.USR1)
    await kernel.recover(OTHER)
    processes.collect(p.h.task.slot, p.parent.pid)
    followsIn(p)
  },
}
/** The parent has been stopped with its group and starts a child elsewhere before it notices. */
function isApart(f: Findings, stop: number, start: (p: Forking) => Partial<ChildStart>): void {
  const p = new Forking(f)
  const how = start(p)
  p.tells(stop)
  const child = p.spawns(how)
  p.has("child", child, {})
  p.has("parent", p.parent, { stoppedBy: stop })
  p.tells(Signal.CONT)
  p.has("parent afterwards", p.parent, {})
  p.has("child afterwards", child, {})
  p.isWhole()
}
/** Another process gets the row of the one that is gone. */
function followsIn(p: Forking): void {
  const next = childOf(p.h, p.h.task)
  p.f.equal("the row", next.slot, p.parent.slot)
  p.remembersNothing("next process", next)
  p.has("next process", next, {})
  p.isWhole()
}

const chosen = coreNamed(process.env.LAB_CORE)
stopClock()
await chooseCore(chosen, coreFile)
const isOld = chosen === Core.TYPESCRIPT
await runCases({ ...(isOld ? turned(missed) : missed), ...same }, () => false)
