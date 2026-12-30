/** What a Worker asks the kernel for itself, and what the page asks, for `stopped.ts`: no program makes these calls. */
import { closePreparedProgram, openedProgram } from "../program-files.ts"
import { programsFor } from "../../../kernel/worker/starting.ts"
import { act as applyAction, LibcOpen } from "../../../kernel/worker/task/spawn.ts"
import { endApp } from "../apps/trees.ts"
import { createHost, startFor, setProcessWord } from "../processes.ts"
import { RebootCommand } from "../../../core/control/boot-types.ts"
import { type FileAction, FileActionKind } from "../../../kernel/abi/calls.ts"
import { Access, FdFlag } from "../../../kernel/abi/wire.ts"
import { type ChildStart, Disposition, MaskChange } from "../../../kernel/tables/process.ts"
import { App, APP_BASE } from "../../../kernel/tables/rows.ts"
import type { PipePair } from "../../../kernel/core/host-calls.ts"
import { InputDemand } from "../../../kernel/core/shared-numbers.ts"
import { packStart, type StartRequest } from "../../../kernel/worker/start-request.ts"
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import type { Stop } from "../../../../../lab/combined/core/stops.ts"
import { hasBegun, type Kernel, ringAlarm, setAlarm } from "../core.ts"
import {
  F,
  FileKind,
  I,
  NONE,
  P,
  PAGE_OWNER,
  PIPE_BASE,
  ProcState,
  Signal,
  W,
  WORKER_BASE,
  WorkerState,
} from "../../../kernel/tables/layout.ts"
import type { ProgramFacts } from "../../../kernel/worker/task/program-facts.ts"
import { Unfinished } from "../../../kernel/worker/task/unfinished.ts"
import { AT_CWD, newWorker, OTHER, WORKER } from "../world.ts"
import { FIFO, makeFifo } from "./added.ts"
import { makeTerminal } from "./page-terminals.ts"
import { pageBeside, pageProcess } from "./page-world.ts"
import { joinApp, pipe, takeSignal } from "./programs.ts"
import { childOf } from "./relatives.ts"

/** A Worker that nobody plays. */
const RESTING = 20
const [HELD, OTHERS] = [1 << Signal.INT, 1 << Signal.PIPE] as const

/** The caller handles SIGINT, and one has come. */
function isSignaled({ task, world: { kernel } }: Hand): void {
  kernel.dispose(task.slot, Signal.INT, Disposition.Handle, false)
  kernel.kill(task.pid, Signal.INT)
}
function spawn({ task, world: { kernel } }: Hand, start: Partial<ChildStart>): void {
  const same = { beginsSession: false, group: undefined, mask: undefined, defaults: 0 }
  kernel.spawnChild(task.slot, { ...same, ...start })
}
const SPAWNS: Readonly<Record<string, Stop>> = {
  "spawn a child with a session": {
    prepare: (h) => void h.open("/etc"),
    call: (h) => spawn(h, { beginsSession: true }),
  },
  "spawn a child with a group, a mask and no handlers": {
    prepare: (h) => {
      const { kernel } = h.world
      kernel.dispose(h.task.slot, Signal.CHLD, Disposition.Handle, true, true)
      kernel.dispose(h.task.slot, Signal.INT, Disposition.Ignore, false)
    },
    call: (h) => spawn(h, { group: 0, mask: 1 << Signal.INT, defaults: -1 }),
  },
}
const opens = (path: string, oflags: number): FileAction => ({
  kind: FileActionKind.OPEN,
  fd: 0,
  path,
  oflags,
  mode: 0,
})
function act({ task, world: { calls } }: Hand, action: FileAction): void {
  applyAction(calls, task, action, new Unfinished(task.slot))
}
const OPENS: Readonly<Record<string, Stop>> = {
  "open a file for a child": {
    call: (h) => act(h, opens("/open/a", LibcOpen.READ)),
  },
  "open a FIFO for a child, whose other end is open": {
    prepare: (h) => {
      makeFifo(h.world)
      const reader = childOf(h, h.task, WORKER)
      h.world.by.open(reader, AT_CWD, FIFO, true, 0, Access.READ, FdFlag.NONBLOCK, 0)
    },
    call: (h) => act(h, opens(FIFO, LibcOpen.WRITE)),
    // First the thread keeps it, and then the child has it.
    several: true,
  },
  "the directory of a child": {
    call: (h) => act(h, { kind: FileActionKind.CHDIR, path: "/open" }),
  },
}
const PROGRAM = "/open/program"
const programFiles = (h: Hand) => programsFor(h.world.calls)
/** Somebody has had it open before. So the handle that the call takes and gives back is on the list of free ones already. */
function putProgram(h: Hand): void {
  h.world.root.put(PROGRAM, new Uint8Array(100), 0o755)
  const fd = h.open(PROGRAM)
  if (fd < 0 || h.world.by.close(h.task, fd) !== 0)
    throw new Error("cannot prepare a closed handle")
}
const openProgram = (h: Hand): ProgramFacts | number =>
  programFiles(h).open(h.task, PROGRAM, new Unfinished(h.task.slot))
/** The handle by which a Worker has it open. */
let opened = 0
function hasOpen(h: Hand, worker: number): void {
  putProgram(h)
  const { world } = h
  if (worker !== WORKER) h.with(newWorker(world.kernel.memory, world.at, worker, world.tasks))
  const facts = openedProgram(h.world.calls, openProgram(h))
  h.with(world)
  opened = facts.handle
}
/** What a start does with the file of its program. */
const SEARCHES: Readonly<Record<string, Stop>> = {
  "open the file of a program": { prepare: putProgram, call: openProgram },
  "keep the open file of a program": {
    // Another Worker keeps the original handle even when the caller is lost.
    prepare: (h) => hasOpen(h, OTHER),
    call: (h) => programFiles(h).keep(h.task.slot, opened),
  },
  "close the open file of a program": {
    prepare: (h) => hasOpen(h, WORKER),
    call: (h) => closePreparedProgram(h.world.calls, h.task.slot, opened),
  },
}
const MASKS: Readonly<Record<string, Stop>> = {
  "another mask": {
    prepare: isSignaled,
    call: (h) => h.world.kernel.changeMask(h.task.slot, MaskChange.Block, HELD),
  },
  "wait with another mask": { call: (h) => h.world.kernel.suspend(h.task.slot, HELD) },
  "take the own mask back": {
    prepare: (h) => {
      h.world.kernel.changeMask(h.task.slot, MaskChange.Set, OTHERS)
      h.world.kernel.suspend(h.task.slot, HELD)
    },
    call: (h) => h.world.kernel.endSuspend(h.task.slot),
  },
  "put a wait aside for a handler": {
    prepare: (h) => void h.world.kernel.suspend(h.task.slot, HELD),
    call: (h) => h.world.kernel.setSuspended(h.task.slot, 0, HELD),
  },
  "begin a part that no signal cuts short": {
    call: (h) => h.world.kernel.critical(h.task.slot, 1),
  },
  "end a part that no signal cuts short": {
    prepare: (h) => {
      isSignaled(h)
      h.world.kernel.critical(h.task.slot, 1)
      h.world.kernel.claimSignal(h.task.slot)
    },
    call: (h) => h.world.kernel.critical(h.task.slot, -1),
  },
  "a signal to handle": {
    prepare: isSignaled,
    call: (h) => h.world.kernel.claimSignal(h.task.slot),
  },
  "take a signal that waits": {
    prepare: (h) => {
      const { kernel } = h.world
      kernel.changeMask(h.task.slot, MaskChange.Block, HELD)
      kernel.kill(h.task.pid, Signal.INT)
    },
    call: (h) => takeSignal(h, Signal.INT),
  },
  "say again that a thread was woken": { call: (h) => h.world.kernel.wakeAgain(h.task.slot) },
  "the last thread of a stopped program stands still": {
    prepare: (h) => {
      const { kernel } = h.world
      const { slot, pid } = childOf(h, h.task, OTHER)
      h.world.programs.setRunning(slot, true)
      kernel.kill(pid, Signal.STOP)
      h.world.programs.setRunning(slot, false)
    },
    call: (h) => h.world.kernel.stoodStill(theChild(h)),
    wakes: true,
  },
}

/** The only child of the caller. */
function theChild({ task, world: { kernel, at } }: Hand): number {
  const isChild = (slot: number): boolean =>
    kernel.proc(slot, P.State) !== ProcState.Free && kernel.proc(slot, P.Parent) === task.slot
  const child = Array.from({ length: at.processes }, (_, slot) => slot).find(isChild)
  if (child === undefined) throw new Error("no child")
  return child
}
const TOOL: StartRequest = {
  path: "/bin/tool",
  argv: ["tool"],
  env: {},
  cwd: "/",
  uid: 1000,
  gid: 100,
  descriptors: [0, NONE, NONE],
}
const REQUEST = packStart(TOOL)
const WITH_TERMINAL = packStart({ ...TOOL, terminal: 0 })
const system = (h: Hand): void => {
  h.world.programs.beFirst(h.task.slot)
  childOf(h, h.task, OTHER)
}
/** An app of the caller and of one that lives in another Worker. */
function app(h: Hand): number {
  joinApp(h)
  childOf(h, h.task, OTHER)
  h.world.words[APP_BASE + App.Begins] = 1
  return h.task.pid
}
/** For so long that the time makes no difference between two tries. */
export function setAlarmOf({ world: { kernel } }: Hand, slot: number, every = 0): void {
  setAlarm(kernel, slot, { left: Infinity, every }, { left: 0, every: 0 })
}
/** The caller handles its alarm, and that should have rung long ago. */
function isLate(h: Hand, every = 0): void {
  const { kernel } = h.world
  kernel.dispose(h.task.slot, Signal.ALRM, Disposition.Handle, false)
  setAlarmOf(h, h.task.slot, every)
  for (const half of [P.AlarmAt, P.AlarmAt + 1]) setProcessWord(kernel, h.task.home, half, 0)
}
const ALARMS: Readonly<Record<string, Stop>> = {
  "set an alarm": { call: (h) => setAlarmOf(h, h.task.slot, 250) },
  "stop the alarm": {
    prepare: (h) => setAlarmOf(h, h.task.slot, 250),
    call: ({ task, world: { kernel } }) =>
      setAlarm(kernel, task.slot, { left: 0, every: 0 }, { left: 0, every: 0 }),
  },
  "the alarm rings": {
    prepare: (h) => isLate(h),
    call: (h) => ringAlarm(h.world.kernel, h.task.slot),
    wakes: true,
  },
  "the alarm rings, and will again": {
    prepare: (h) => isLate(h, Infinity),
    call: (h) => ringAlarm(h.world.kernel, h.task.slot),
    wakes: true,
  },
}
function livePipe(kernel: Kernel, slot: number, [read, write]: PipePair): number {
  const reader = kernel.file(slot, read)
  const writer = kernel.file(slot, write)
  if (reader === NONE || writer === NONE) throw new Error("missing pipe descriptor")
  const readKind: FileKind = kernel.fileWord(reader, F.Kind)
  const writeKind: FileKind = kernel.fileWord(writer, F.Kind)
  if (readKind !== FileKind.PipeRead) throw new Error("no reading end")
  if (writeKind !== FileKind.PipeWrite) throw new Error("no writing end")
  const pipe = kernel.fileWord(reader, F.Target)
  if (pipe !== kernel.fileWord(writer, F.Target)) throw new Error("mismatched pipe ends")
  const row = PIPE_BASE + pipe * I.WORDS
  if (pipe < 0 || pipe >= kernel.at.pipes || !kernel.words[row + I.State])
    throw new Error("the pipe is not live")
  if (kernel.words[row + I.Readers] !== 1 || kernel.words[row + I.Writers] !== 1)
    throw new Error("the pipe needs one reader and one writer")
  return pipe
}

function pagePipes({ world: { kernel } }: Hand, inSweep = false): void {
  const { core } = kernel
  const pairs = core ? core.pipes(host, 3, true) : kernel.pipes(host, 3)
  if (inSweep) return
  if (kernel.worker !== PAGE_OWNER) throw new Error("the page must make its own pipes")
  if (typeof pairs === "number") throw new Error(`could not make page pipes: ${pairs}`)
  const pipes = new Set(Array.from(pairs, (pair) => livePipe(kernel, host, pair)))
  if (pairs.length !== 3 || pipes.size !== 3) throw new Error("expected three distinct page pipes")
  if (!core) return
  for (const [at, [, writer]] of pairs.entries()) {
    const expected = at === 0 ? InputDemand.Waiting : InputDemand.Wanted
    if (core.inputDemand(host, writer) !== expected) throw new Error(`wrong demand on pipe ${at}`)
  }
}

/** The process that `prepare` made for the page. */
let host = 0
const PAGES: Readonly<Record<string, Stop>> = {
  "a process of the page": { call: (h) => createHost(h.world.kernel, OTHER) },
  "the page's process begins in the root directory": {
    prepare: (h) => void (host = createHost(h.world.kernel, OTHER)),
    call: (h) => h.world.kernel.core!.settleIn(host),
  },
  "several pipes of the page": {
    worker: PAGE_OWNER,
    prepare: (h) => void (host = pageProcess(pageBeside(h.world))),
    call: pagePipes,
  },
  "end a Worker that rests": {
    prepare: ({ world: { words } }) => {
      words[WORKER_BASE + RESTING * W.WORDS + W.State] = WorkerState.Idle
    },
    call: ({ world: { kernel } }) => kernel.retire(RESTING, kernel.restingSince(RESTING)),
  },
  "the page signals one process": {
    prepare: (h) => void childOf(h, h.task, OTHER),
    call: (h) => h.world.kernel.kill(h.world.kernel.proc(theChild(h), P.Pid), Signal.CHLD),
    wakes: true,
  },
  "the page signals a group": {
    prepare: (h) => {
      const { slot, pid } = childOf(h, h.task, OTHER)
      h.world.kernel.setpgid(h.task.slot, slot, pid)
    },
    call: (h) => h.world.kernel.killGroup(h.world.kernel.proc(theChild(h), P.Pid), Signal.INT),
    several: true,
    wakes: true,
  },
  // Rust puts the request into blocks of the page's process first.
  "start a program of the page": {
    prepare: (h) => void pipe(h),
    call: (h) => startFor(h.world.kernel, h.task.slot, REQUEST),
    several: true,
  },
  "start a program of the page with a terminal": {
    prepare: (h) => {
      pipe(h)
      makeTerminal(h.world.kernel)
    },
    call: (h) => startFor(h.world.kernel, h.task.slot, WITH_TERMINAL),
    several: true,
  },
  "start process number 1 for the page": {
    prepare: (h) => void pipe(h),
    call: (h) => startFor(h.world.kernel, h.task.slot, REQUEST, true),
    several: true,
  },
  "signal an app": {
    prepare: app,
    call: (h) => endApp(h.world.kernel, h.task.pid, Signal.INT),
    several: true,
    wakes: true,
  },
  "a program of the page has begun": {
    prepare: app,
    call: (h) => hasBegun(h.world.kernel, h.task.slot),
  },
  "be the first process": { call: (h) => h.world.programs.beFirst(h.task.slot) },
  "turn a system off": {
    prepare: system,
    call: (h) => h.world.kernel.reboot(RebootCommand.POWER_OFF),
    several: true,
    wakes: true,
  },
  "stop a system": {
    prepare: system,
    call: (h) => h.world.kernel.forceStop(),
    several: true,
    wakes: true,
  },
  "end all programs": {
    prepare: system,
    call: (h) => h.world.kernel.endEverybody(),
    several: true,
    wakes: true,
  },
}
export const HOST_STOPS: Readonly<Record<string, Stop>> = {
  ...SPAWNS,
  ...OPENS,
  ...MASKS,
  ...ALARMS,
  ...PAGES,
  ...SEARCHES,
}
