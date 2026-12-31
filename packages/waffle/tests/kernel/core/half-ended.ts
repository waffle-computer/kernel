/**
 * The end of a process takes several changes, and whoever makes them can be cut off between two, as by a full stack. When its first
 * thread has left and nobody has begun the other one, that is whoever sends the signal, or the page that buries a Worker. No thread is
 * left to go on with the end then. Here such calls are cut off at every step. In a process of its own:
 * `LAB_CORE=rust-checked bun packages/waffle/tests/kernel/core/half-ended.ts [CASE...]`. The core in TypeScript keeps the fault, see
 * `HALF_IN_TYPESCRIPT`.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { abandonCall, repair } from "../../../../../lab/combined/core/stops.ts"
import {
  Job,
  P,
  PAGE_OWNER,
  ProcState,
  Signal,
  THREAD_OVER,
} from "../../../kernel/tables/layout.ts"
import { Ioctl, PtyFlag } from "../../../kernel/tables/termios.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { copyInto, copyOf, restore, type Tables, tablesOf } from "../compared-tables.ts"
import { endProcess, setProcessWord } from "../processes.ts"
import { processRow } from "../audit/processes.ts"
import { broken, GONE, newWorker, OTHER, stopClock, WORKER, type World } from "../world.ts"
import { Core, coreNamed } from "./builds.ts"
import { coreFile } from "./files.ts"
import { type Case, type Findings, hasToFail, runCases } from "./findings.ts"
import {
  close,
  closeAtExec,
  kill,
  made,
  moved,
  net,
  pipe,
  read,
  setsid,
  socketPair,
  wait,
  wordAt,
} from "./programs.ts"
import { coreOf } from "./page-world.ts"
import { childOf, NEXT, START, thread } from "./relatives.ts"
import { as } from "./stopped-sockets.ts"
import type { PageCore } from "../../../kernel/core/page.ts"
import { PageFilesInRust } from "../../../kernel/core/page-files-in-rust.ts"
import type { PageOwner } from "../../../kernel/core/page-in-rust.ts"
import { Processes } from "../../../kernel/lane/processes.ts"
import { nextTurn } from "../../../kernel/tables/sleep.ts"
import { required } from "../../../kernel/core/starting-in-rust.ts"
import { chooseCore } from "./version.ts"

class CutOff extends Error {}
const NEVER = Infinity
/** The end of the child has more steps than this. */
const FEW_STEPS = 10
const PROC = "runtime_proc"
/** Where these programs have their answers, and where `waitid` says which child has ended and how. */
const [ANSWER, ENDED_PID, ENDED_STATUS] = [256, 256, 264] as const
/** The descriptors. Only the child can write to the pipe once a case has begun. */
const [READER, WRITER, MASTER, SLAVE] = [0, 1, 2, 3] as const
/** They take the numbers of the writer and the slave, which are closed by then. */
const [SENDER, RECEIVER] = [WRITER, SLAVE] as const
/** What a message takes: the numbers of its files, and its bytes. */
const [FILES, BYTES] = [1024, 1040] as const

function must(what: string, isRight: boolean): void {
  if (!isRight) throw new Error(what)
}

type Call = (h: Hand) => unknown
interface Cut {
  /** The Worker whose call was cut off, for its next one. */
  readonly world: World
  /** Whether what it did about that was cut off too. */
  readonly isTwice: boolean
}
/** Makes a call again and again on the same tables, and cuts it off. */
class Tries {
  private readonly live: Tables
  private readonly before: Tables
  /** The tables as they were when the call was cut off. */
  private readonly relic: Tables
  private readonly others = new Map<number, World>()
  constructor(
    private readonly h: Hand,
    private readonly worker: number,
    private readonly call: Call,
  ) {
    this.live = tablesOf(h.world)
    this.before = copyOf(this.live)
    this.relic = copyOf(this.live)
  }
  /** Somebody whom nobody cuts off, the same for all tries. */
  other(worker = OTHER): World {
    const known = this.others.get(worker)
    if (known) return known
    const { kernel, at, tasks } = this.h.world
    const other = newWorker(kernel.memory, at, worker, tasks)
    this.others.set(worker, other)
    return other
  }
  /**
   * Cuts the call off after so many steps, and then the same with what the Worker does about that, after `again` more. Nothing when
   * the call was over before.
   */
  async cut(steps: number, again = NEVER): Promise<Cut | undefined> {
    const { h, live, before, relic } = this
    const { kernel, at, tasks } = h.world
    restore(live, before)
    let left = NEVER
    let cuts = 0
    const step = (): void => {
      if (left-- > 0) return
      if (cuts++ === 0) copyInto(relic, live)
      left = cuts === 1 ? again : NEVER
      throw new CutOff("cut off")
    }
    const world = newWorker(kernel.memory, at, this.worker, tasks, step)
    left = steps
    try {
      await this.call(h.with(world).as(0))
      if (cuts === 0) return undefined
    } catch (error) {
      if (!(error instanceof CutOff)) throw error
    }
    try {
      abandonCall(world)
    } catch (error) {
      if (!(error instanceof CutOff)) throw error
    }
    left = NEVER
    return { world, isTwice: cuts > 1 }
  }
  /** Whether the process is as before the call: all that the call has changed was taken back, or it hasn't come that far. */
  isUntouched({ slot }: Task): boolean {
    const row = processRow(slot)
    const words = (tables: Tables): Int32Array => tables.kernel.subarray(row, row + P.WORDS)
    const now = words(this.live)
    return words(this.before).every((word, at) => at === P.Wake || word === now[at])
  }
  /** The steps after which `child` is neither as before nor over, when only the last change is taken back. */
  async halfway(child: Task): Promise<readonly number[]> {
    const steps: number[] = []
    for (let step = 0; await this.cut(step); step++) {
      copyInto(this.live, this.relic)
      const page = this.other(PAGE_OWNER)
      repair.with(page, this.worker)
      const isOver = page.kernel.proc(child.slot, P.State) !== ProcState.Running
      if (!isOver && !this.isUntouched(child)) steps.push(step)
    }
    must(`more than ${steps.length} steps in the middle of its end`, steps.length > FEW_STEPS)
    return steps
  }
  /** The Worker is lost where it was cut off, and the page buries it. */
  async lose(): Promise<void> {
    copyInto(this.live, this.relic)
    const page = this.other(PAGE_OWNER)
    repair.with(page, this.worker)
    await page.kernel.recover(this.worker)
  }
}

/** The parent, which makes all calls. Its row says that it runs beside the Worker under test, so that it outlives that. */
const PARENT = 0
interface Scene {
  readonly h: Hand
  readonly child: Task
}
function newParent(): Hand {
  const h = new Hand(false)
  must("the parent is the first", h.task.slot === PARENT)
  setProcessWord(h.world.kernel, PARENT, P.Worker, OTHER)
  must("a pipe", pipe(h) === 0)
  return h
}
/** The child runs in the Worker `lives`. */
function begin(lives: number): Scene {
  const h = newParent()
  const child = childOf(h, h.task, lives)
  must("the caller closes its writer", close(h, WRITER) === 0)
  return { h, child }
}
/** The child leads a session at a terminal whose last master the caller has. */
function beginAtTerminal(): Scene {
  const h = newParent()
  must("a terminal", made(h, PROC, "tty_openpt", 0, ANSWER) === 0)
  must("its master", wordAt(h, ANSWER) === MASTER)
  wordAt(h, ANSWER, 0)
  must("it is unlocked", made(h, PROC, "tty_ioctl", MASTER, Ioctl.TIOCSPTLCK, ANSWER) === 0)
  must("its slave", made(h, PROC, "tty_open_peer", MASTER, PtyFlag.NOCTTY, ANSWER) === 0)
  must("the last descriptor", wordAt(h, ANSWER) === SLAVE)
  const child = childOf(h, h.task, OTHER)
  as(h, child, () => {
    must("a session", setsid(h) > 0)
    must("its terminal", made(h, PROC, "tty_ioctl", SLAVE, Ioctl.TIOCSCTTY, 0) === 0)
    must("the child closes the master", close(h, MASTER) === 0)
  })
  for (const fd of [WRITER, SLAVE]) must(`the caller closes ${fd}`, close(h, fd) === 0)
  return { h, child }
}
/** The same, but only a message has that master, in the queue of the socket `RECEIVER`. */
function beginAtSentTerminal(): Scene {
  const scene = beginAtTerminal()
  const { h } = scene
  must("two sockets", socketPair(h) === 0)
  wordAt(h, FILES, MASTER)
  const sent = net(h, "sendmsg", SENDER, BYTES, 1, 0, 0, 0, FILES, 1, ANSWER)
  must("the master is in a message", sent === 0)
  for (const fd of [MASTER, SENDER]) must(`the caller closes ${fd}`, close(h, fd) === 0)
  return scene
}
const firstLeaves = ({ h, child }: Scene): void =>
  endProcess(h.world.kernel, child.slot, THREAD_OVER)
/** The first thread has left, and nobody has begun the other one. A signal ends the process in the call of whoever sends it. */
function waitsForNobody(scene: Scene): Scene {
  thread(scene.h, scene.child, false)
  firstLeaves(scene)
  return scene
}

/** The child is over for everybody: its parent has it from `waitid`, and nothing that it had is open. */
function isGone(f: Findings, when: string, { h, child }: Scene, signal: Signal): void {
  const { kernel } = h.world
  h.as(0)
  f.equal(`${when}: waitid`, wait(h), 0)
  f.equal(`${when}: the child that has ended`, wordAt(h, ENDED_PID), child.pid)
  f.equal(`${when}: how it has ended`, wordAt(h, ENDED_STATUS), signal)
  f.equal(`${when}: its row`, kernel.proc(child.slot, P.State), ProcState.Free)
  f.equal(`${when}: a read of its pipe`, read(h, READER, 1), 0)
  f.equal(`${when}: the bytes that come`, moved(h), 0)
  f.equal(`${when}: the tables`, broken(h.world).join("; "), "")
}
/** Somebody sends SIGKILL once more, and the process is over. */
function endsNow(f: Findings, when: string, scene: Scene, tries: Tries, signal: Signal): void {
  const { h, child } = scene
  h.with(tries.other()).as(0)
  // Then the second signal is the first that counts.
  const isUntouched = tries.isUntouched(child)
  f.equal(`${when}: a second SIGKILL`, kill(h, child.pid, Signal.KILL), 0)
  isGone(f, when, scene, isUntouched ? Signal.KILL : signal)
}

/** What ends the child in the call of somebody else. */
interface End {
  readonly begin: () => Scene
  readonly call: (h: Hand, child: Task) => unknown
  readonly signal: Signal
}
const ENDS: Readonly<Record<string, End>> = {
  SIGKILL: {
    begin: () => begin(OTHER),
    call: (h, child) => kill(h, child.pid, Signal.KILL),
    signal: Signal.KILL,
  },
  "the last close of its terminal": {
    begin: beginAtTerminal,
    call: (h) => close(h, MASTER),
    signal: Signal.HUP,
  },
  // The change is over by then, and the files that it leaves close before others get the lock.
  "the last close of a socket with its terminal in a message": {
    begin: beginAtSentTerminal,
    call: (h) => close(h, RECEIVER),
    signal: Signal.HUP,
  },
}
type Tried = (f: Findings, scene: Scene, tries: Tries, signal: Signal) => Promise<void>
const afterEnd = ({ begin, call, signal }: End, tried: Tried, worker = WORKER): Case => {
  return (f) => {
    const scene = waitsForNobody(begin())
    return tried(f, scene, new Tries(scene.h, worker, (h) => call(h, scene.child)), signal)
  }
}
const atEachStep =
  (then: (...given: [...Parameters<Tried>, when: string]) => void | Promise<void>): Tried =>
  async (f, scene, tries, signal) => {
    await tries.halfway(scene.child)
    for (let step = 0; f.wrong.length === 0 && (await tries.cut(step)); step++)
      await then(f, scene, tries, signal, `cut off at step ${step}`)
  }
/** The parent sleeps in `waitid` and nobody sends anything more, so it has to hear of the end by itself. */
const isHeard: Tried = async (f, scene, tries, signal) => {
  const { h, child } = scene
  const wakes = h.world.kernel.proc(PARENT, P.Wake)
  await atEachStep((...[, , , , when]) => {
    if (tries.isUntouched(child)) return
    const { kernel } = h.with(tries.other()).world
    f.isTrue(`${when}: its parent sleeps on`, kernel.proc(PARENT, P.Wake) !== wakes)
    isGone(f, when, scene, signal)
  })(f, scene, tries, signal)
}
const goesOn = atEachStep((f, scene, tries, signal, when) => endsNow(f, when, scene, tries, signal))
const isLost = atEachStep(async (f, scene, tries, signal, when) => {
  await tries.lose()
  endsNow(f, when, scene, tries, signal)
})
/** What the Worker does about it is cut off at any step too, as when the stack is still full. */
const cutAgain =
  (then: (h: Hand, tries: Tries, cut: Cut, child: Task) => unknown): Tried =>
  async (f, scene, tries, signal) => {
    const [first] = await tries.halfway(scene.child)
    let again = 0
    for (; f.wrong.length === 0; again++) {
      const cut = await tries.cut(first!, again)
      if (!cut?.isTwice) break
      await then(scene.h, tries, cut, scene.child)
      endsNow(f, `cut off at step ${first}, and ${again} steps later`, scene, tries, signal)
    }
    if (f.wrong.length === 0) f.isTrue(`only ${again} steps more`, again > FEW_STEPS)
  }
const nextCallRepairs = cutAgain((h, _, { world }) => kill(h.with(world).as(0), h.task.pid, 0))
/** No descriptor of these programs. */
const NOT_OPEN = 9
/** What the page calls next. It has its core only from call to call, and none while it has the lock. */
type NextOfPage = (kernel: World["kernel"], child: Task) => unknown
const NEXT_OF_PAGE: Readonly<Record<string, NextOfPage>> = {
  "it waits for the lock": (kernel) => kernel.awaitLock(),
  // The first try finds the lock taken by the page itself, and makes up for what was cut off before the next one.
  "it makes a call": (kernel) =>
    kernel.whenFree(() =>
      required(kernel.pageCore as PageCore, "close", (rust) => rust.close(PARENT, NOT_OPEN)),
    ),
  "it buries a Worker": (kernel) => kernel.recover(GONE),
  "it frees deleted files": (kernel) => {
    const files = new PageFilesInRust(kernel.pageCore as PageCore)
    return kernel.whenFree(() => files.reapStep())
  },
  async "it looks at a file"(kernel) {
    const files = new PageFilesInRust(kernel.pageCore as PageCore)
    return kernel.whenFree(() => files.sure(files.isThere("/")))
  },
  async "it ends the program of a lane"(kernel, { pid }) {
    const { signal } = new AbortController()
    const processes = new Processes(kernel as unknown as PageOwner, signal)
    processes.kill(processes.of(pid))
    while (kernel.mutex.held()) await nextTurn()
  },
}
const pageRepairs = (next: NextOfPage): Tried =>
  cutAgain(async (_, __, { world }, child) => {
    const { kernel } = world
    kernel.pageCore = coreOf(world)
    kernel.core = undefined
    await next(kernel, child)
  })
const burialRepairs = cutAgain(async (_, tries) => {
  const page = tries.other(PAGE_OWNER)
  repair.with(page, WORKER)
  await page.kernel.recover(WORKER)
})
const FATES: Readonly<Record<string, Tried>> = {
  "is cut off at any step, and a second SIGKILL and waitid end the process": goesOn,
  "is cut off at any step, and the parent that waits hears of the end": isHeard,
  "is cut off at any step, and so is the repair, and the next call of that Worker makes up for it":
    nextCallRepairs,
  "is cut off at any step, and so is the repair, and the burial makes up for it": burialRepairs,
  "is lost with its Worker at any step, and the burial goes on with it": isLost,
}

/** A process of the Worker that is buried, or its last thread. */
const BURIED: Readonly<Record<string, () => Scene>> = {
  "a program": () => begin(GONE),
  "a program with a thread that has not begun"() {
    const scene = begin(GONE)
    thread(scene.h, scene.child, false)
    return scene
  },
  "a program whose first thread has left"() {
    const scene = begin(GONE)
    setProcessWord(scene.h.world.kernel, thread(scene.h, scene.child, true), P.Worker, GONE)
    firstLeaves(scene)
    return scene
  },
}
/** Its other thread has started the next program, and has left. */
function beginNext(lives: number): Scene {
  const scene = begin(lives)
  const { h, child } = scene
  as(h, child, () => must("closes with exec", closeAtExec(h, WRITER) === 0))
  const by = thread(h, child, true)
  h.world.programs.replace(by, START, NEXT)
  endProcess(h.world.kernel, by, THREAD_OVER)
  return scene
}
/** What stands in the row of a process that waits for a Worker with its next program. */
function nextProgram(f: Findings, when: string, { h, child: { slot } }: Scene): void {
  const { kernel } = h.world
  const says = (what: string, field: P, value: number): void =>
    f.equal(`${when}: ${what}`, kernel.proc(slot, field), value)
  says("the state", P.State, ProcState.Ready)
  says("the job", P.Job, Job.Exec)
  says("the program after it", P.After, Job.None)
  says("its first thread has left", P.FirstLeft, 0)
  says("how it ends", P.Exit, 0)
  says("programs that it has begun", P.Executed, 1)
  f.equal(`${when}: a read of its pipe`, read(h.as(0), READER, 1), 0)
  f.equal(`${when}: the tables`, broken(h.world).join("; "), "")
}
/** The page is cut off at any step of a burial, and then it buries that Worker again. */
const buried =
  (prepare: () => Scene, check: (f: Findings, when: string, scene: Scene) => void): Case =>
  async (f) => {
    const scene = prepare()
    const { h } = scene
    const tries = new Tries(h, PAGE_OWNER, ({ world }) => world.kernel.recover(GONE))
    let steps = 0
    for (; f.wrong.length === 0 && (await tries.cut(steps)); steps++) {
      h.with(tries.other(PAGE_OWNER))
      await h.world.kernel.recover(GONE)
      h.with(tries.other())
      check(f, `cut off at step ${steps}`, scene)
    }
    if (f.wrong.length === 0) f.isTrue(`only ${steps} steps`, steps > FEW_STEPS)
  }

const cases: Record<string, Case> = {
  async "the last thread that leaves for the next program is cut off at any step, and that program is there"(
    f,
  ) {
    const scene = beginNext(WORKER)
    const { h, child } = scene
    const leaves: Call = ({ world }) => endProcess(world.kernel, child.slot, THREAD_OVER)
    const tries = new Tries(h, WORKER, leaves)
    await tries.halfway(child)
    for (let step = 0; f.wrong.length === 0 && (await tries.cut(step)); step++) {
      h.with(tries.other())
      if (!tries.isUntouched(child)) nextProgram(f, `cut off at step ${step}`, scene)
    }
  },
  "the page is cut off at any step of a burial, and the next one finds a program that goes on with another":
    buried(() => beginNext(GONE), nextProgram),
}
for (const [what, next] of Object.entries(NEXT_OF_PAGE))
  cases[
    `SIGKILL of the page is cut off, and so is the repair at any step, and the page makes up for it when ${what}`
  ] = afterEnd(ENDS.SIGKILL!, pageRepairs(next), PAGE_OWNER)
for (const [name, end] of Object.entries(ENDS))
  for (const [fate, tried] of Object.entries(FATES)) cases[`${name} ${fate}`] = afterEnd(end, tried)
for (const [name, prepare] of Object.entries(BURIED))
  cases[`the page is cut off at any step of a burial, and the next one ends ${name}`] = buried(
    prepare,
    (f, when, scene) => isGone(f, when, scene, Signal.KILL),
  )

/** What stays half ended with the core in TypeScript, so these cases have to fail there. */
const HALF_IN_TYPESCRIPT: readonly string[] = [
  "SIGKILL is cut off at any step, and a second SIGKILL and waitid end the process",
  "SIGKILL is cut off at any step, and the parent that waits hears of the end",
  "the last thread that leaves for the next program is cut off at any step, and that program is there",
  "the page is cut off at any step of a burial, and the next one finds a program that goes on with another",
  "the page is cut off at any step of a burial, and the next one ends a program",
  "the page is cut off at any step of a burial, and the next one ends a program with a thread that has not begun",
  "the page is cut off at any step of a burial, and the next one ends a program whose first thread has left",
]
stopClock()
const chosen = coreNamed(process.env.LAB_CORE)
await chooseCore(chosen, coreFile)
const inTypescript = chosen === Core.TYPESCRIPT
if (inTypescript) for (const name of HALF_IN_TYPESCRIPT) cases[name] = hasToFail(cases[name]!)
// A script has no terminals in TypeScript, and what that does after a call that was cut off has no steps.
const isOnlyInRust = (name: string): boolean => /terminal|repair/.test(name)
await runCases(cases, (name) => inTypescript && isOnlyInRust(name))
