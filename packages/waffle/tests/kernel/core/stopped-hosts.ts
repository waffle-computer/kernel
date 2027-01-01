/** What a Worker asks the kernel for itself, and what the page asks, for `stopped.ts`: no program makes these calls. */
import { SILENT_CHILD } from "../callers.ts"
import { closePreparedProgram, openedProgram } from "../program-files.ts"
import { programsFor } from "../../../kernel/worker/starting.ts"
import { act as applyAction, LibcOpen } from "../../../kernel/worker/task/spawn.ts"
import { endApp } from "../apps/trees.ts"
import { orphansOf } from "../audit/handles.ts"
import { completed, selectedCore } from "../host-reply.ts"
import { createHost, setProcessWord } from "../processes.ts"
import { RebootCommand } from "../../../core/control/boot-types.ts"
import { type FileAction, FileActionKind } from "../../../kernel/abi/calls.ts"
import { Access, FdFlag, SignalMode } from "../../../kernel/abi/wire.ts"
import { type ChildStart, MaskChange } from "../../../kernel/tables/process.ts"
import { App, APP_BASE } from "../../../kernel/tables/rows.ts"
import { type AlarmSetting, alarmOf } from "../../../kernel/tables/alarms.ts"
import type { Scheduler } from "../../../kernel/core/host/scheduler.ts"
import type { PipePair } from "../../../kernel/core/host-calls.ts"
import { InputDemand } from "../../../kernel/core/shared-numbers.ts"
import { StartingInRust } from "../../../kernel/core/starting-in-rust.ts"
import { packStart, type StartRequest } from "../../../kernel/worker/start-request.ts"
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import type { Stop } from "../../../../../lab/combined/core/stops.ts"
import {
  F,
  FD_PREOPEN,
  FileKind,
  G,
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
import { AT_CWD, newWorker, OTHER, WORKER, type World } from "../world.ts"
import { FIFO, makeFifo } from "./added.ts"
import { makeTerminal } from "./page-terminals.ts"
import { pageBeside, pageProcess } from "./page-world.ts"
import { joinApp, pipe, takeSignal } from "./programs.ts"
import { childOf } from "./relatives.ts"

/** A Worker that nobody plays. */
const RESTING = 20
const [HELD, OTHERS] = [1 << Signal.INT, 1 << Signal.PIPE] as const

/** The caller handles SIGINT, and one has come. */
function isSignaled({ task, world }: Hand): void {
  world.by.setSignal(task, Signal.INT, SignalMode.HANDLE)
  world.signals.kill(task.pid, Signal.INT)
}
function spawn({ task, world }: Hand, start: Partial<ChildStart>): void {
  const slot = world.processes.trySpawn(task.slot, start)
  if (slot < 0) throw new Error(`spawn failed: ${slot}`)
}
const SPAWNS: Readonly<Record<string, Stop>> = {
  "spawn a child with a session": {
    prepare: (h) => void h.open("/etc"),
    call: (h) => spawn(h, { beginsSession: true }),
  },
  "spawn a child with a group, a mask and no handlers": {
    prepare: (h) => {
      h.world.by.setSignal(h.task, Signal.CHLD, SILENT_CHILD)
      h.world.by.setSignal(h.task, Signal.INT, SignalMode.IGNORE)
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
const openProgram = (h: Hand): ProgramFacts =>
  openedProgram(h.world.calls, programFiles(h).open(h.task, PROGRAM, new Unfinished(h.task.slot)))
/** The handle by which a Worker has it open. */
let opened = 0
function hasOpen(h: Hand, worker: number): void {
  putProgram(h)
  const { world } = h
  if (worker !== WORKER) h.with(newWorker(world.kernel.memory, world.at, worker, world.tasks))
  const facts = openProgram(h)
  h.with(world)
  opened = facts.handle
}
function keepProgram(h: Hand): void {
  const { slot } = h.task
  const answer = programFiles(h).keep(slot, opened)
  if (answer !== 0 || h.world.kernel.proc(slot, P.Uses) === 0)
    throw new Error(`the process did not keep its program: ${answer}`)
}
/**
 * Only the lost Worker has the file of a program that it was about to start. Whoever buries it closes that, and nobody does so here.
 * Only a Worker with its number may.
 */
function closesProgram({ kernel, files, at, tasks }: World): readonly string[] {
  const { core } = newWorker(kernel.memory, at, WORKER, tasks).kernel
  return orphansOf(files, WORKER)
    .map((handle) => core?.forgetProgram(tasks[0]!.slot, handle))
    .filter((answer) => answer !== 0)
    .map((answer) => `the program of the lost Worker did not close: ${answer}`)
}
/** What a start does with the file of its program. */
const SEARCHES: Readonly<Record<string, Stop>> = {
  "open the file of a program": {
    prepare: putProgram,
    call: openProgram,
    afterStop: closesProgram,
  },
  "keep the open file of a program": {
    // Another Worker keeps the original handle even when the caller is lost.
    prepare: (h) => hasOpen(h, OTHER),
    call: keepProgram,
  },
  "close the open file of a program": {
    prepare: (h) => hasOpen(h, WORKER),
    call: (h) => closePreparedProgram(h.world.calls, h.task.slot, opened),
    afterStop: closesProgram,
  },
}
const MASKS: Readonly<Record<string, Stop>> = {
  "another mask": {
    prepare: isSignaled,
    call: (h) => h.world.signals.changeMask(h.task.slot, MaskChange.Block, HELD),
  },
  "wait with another mask": { call: (h) => h.world.signals.suspend(h.task.slot, HELD) },
  "take the own mask back": {
    prepare: (h) => {
      h.world.signals.changeMask(h.task.slot, MaskChange.Set, OTHERS)
      h.world.signals.suspend(h.task.slot, HELD)
    },
    call: (h) => h.world.signals.endSuspend(h.task.slot),
  },
  "put a wait aside for a handler": {
    prepare: (h) => void h.world.signals.suspend(h.task.slot, HELD),
    call: (h) => h.world.signals.setSuspended(h.task.slot, false, HELD),
  },
  "begin a part that no signal cuts short": {
    call: (h) => h.world.signals.critical(h.task.slot, true),
  },
  "end a part that no signal cuts short": {
    prepare: (h) => {
      isSignaled(h)
      h.world.signals.critical(h.task.slot, true)
      h.world.signals.claimSignal(h.task.slot)
    },
    call: (h) => h.world.signals.critical(h.task.slot, false),
  },
  "a signal to handle": {
    prepare: isSignaled,
    call: (h) => h.world.signals.claimSignal(h.task.slot),
  },
  "take a signal that waits": {
    prepare: (h) => {
      h.world.signals.changeMask(h.task.slot, MaskChange.Block, HELD)
      h.world.signals.kill(h.task.pid, Signal.INT)
    },
    call: (h) => takeSignal(h, Signal.INT),
  },
  "say again that a thread was woken": { call: (h) => h.world.wakes.wakeAgain(h.task.slot) },
  "the last thread of a stopped program stands still": {
    prepare: (h) => {
      const { slot, pid } = childOf(h, h.task, OTHER)
      h.world.programs.setRunning(slot, true)
      h.world.signals.kill(pid, Signal.STOP)
      h.world.programs.setRunning(slot, false)
    },
    call: (h) => h.world.processes.stoodStill(theChild(h)),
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
/** By their places in `USERS`. After each stop somebody looks at the files for them. */
const ONLOOKERS = [1, 3] as const
/** The onlookers belong to the page. So they outlive the system, and can still make calls. */
function system(h: Hand): void {
  const { kernel, programs, tasks } = h.world
  for (const at of ONLOOKERS) setProcessWord(kernel, tasks[at]!.slot, P.IsPage, 1)
  programs.beFirst(h.task.slot)
  childOf(h, h.task, OTHER)
}
/** An app of the caller and of one that lives in another Worker. */
function app(h: Hand): number {
  joinApp(h)
  childOf(h, h.task, OTHER)
  h.world.words[APP_BASE + App.Begins] = 1
  return h.task.pid
}
const NO_ALARM: AlarmSetting = { left: 0, every: 0 }
/** Which thread sees to the alarm of its process. */
const ringerOf = (kernel: Scheduler, slot: number): number =>
  kernel.proc(kernel.homeOf(slot), P.AlarmBy) - 1
function expectRinger(kernel: Scheduler, slot: number, expected: number): void {
  const ringer = ringerOf(kernel, slot)
  if (ringer !== expected) throw new Error(`thread ${ringer} rings instead of ${expected}`)
}
/** Answers what was set before. */
function exchangeAlarm(kernel: Scheduler, slot: number, next: AlarmSetting): AlarmSetting {
  const old = { left: Number.NaN, every: Number.NaN }
  completed(selectedCore(kernel).exchangeAlarm(slot, old, next), "exchange the alarm")
  expectRinger(kernel, slot, next.left === 0 ? NONE : slot)
  return old
}
/** For so long that the time makes no difference between two tries. */
export function setAlarmOf({ world: { kernel } }: Hand, slot: number, every = 0): void {
  const old = exchangeAlarm(kernel, slot, { left: Infinity, every })
  if (old.left !== 0 || old.every !== 0)
    throw new Error(`an alarm was set before: ${old.left}, ${old.every}`)
  if (alarmOf(kernel, slot) !== Infinity) throw new Error("the alarm rings too early")
}
const EVERY = 250
function stopAlarm({ task, world: { kernel } }: Hand): void {
  const old = exchangeAlarm(kernel, task.slot, NO_ALARM)
  if (old.left !== Infinity || old.every !== EVERY)
    throw new Error(`another alarm was set: ${old.left}, ${old.every}`)
}
/** The caller handles its alarm, and that should have rung long ago. */
function isLate(h: Hand, every = 0): void {
  const { kernel } = h.world
  h.world.by.setSignal(h.task, Signal.ALRM, SignalMode.HANDLE)
  setAlarmOf(h, h.task.slot, every)
  for (const half of [P.AlarmAt, P.AlarmAt + 1]) setProcessWord(kernel, h.task.home, half, 0)
  if (kernel.deliverable(h.task.slot)) throw new Error("the alarm has rung already")
}
/** `ringer` is who sees to the alarm afterwards. */
function ring({ task: { slot }, world: { kernel } }: Hand, ringer: number): void {
  completed(selectedCore(kernel).ringAlarm(slot), "ring the alarm")
  if (!kernel.deliverable(slot)) throw new Error("the caller does not hear its alarm")
  expectRinger(kernel, slot, ringer)
}
const ALARMS: Readonly<Record<string, Stop>> = {
  "set an alarm": { call: (h) => setAlarmOf(h, h.task.slot, EVERY) },
  "stop the alarm": { prepare: (h) => setAlarmOf(h, h.task.slot, EVERY), call: stopAlarm },
  "the alarm rings": {
    prepare: (h) => isLate(h),
    call: (h) => ring(h, NONE),
    wakes: true,
  },
  "the alarm rings, and will again": {
    prepare: (h) => isLate(h, Infinity),
    call: (h) => ring(h, h.task.slot),
    wakes: true,
  },
}
function livePipe(kernel: Scheduler, slot: number, [read, write]: PipePair): number {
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
  const core = selectedCore(kernel)
  const pairs = core.pipes(host, 3, true)
  if (inSweep) return
  if (kernel.worker !== PAGE_OWNER) throw new Error("the page must make its own pipes")
  if (typeof pairs === "number") throw new Error(`could not make page pipes: ${pairs}`)
  const pipes = new Set(Array.from(pairs, (pair) => livePipe(kernel, host, pair)))
  if (pairs.length !== 3 || pipes.size !== 3) throw new Error("expected three distinct page pipes")
  for (const [at, [, writer]] of pairs.entries()) {
    const expected = at === 0 ? InputDemand.Waiting : InputDemand.Wanted
    if (core.inputDemand(host, writer) !== expected) throw new Error(`wrong demand on pipe ${at}`)
  }
}

/** The process that `prepare` made for the page. */
let host = 0
function settleIn({ world: { kernel } }: Hand): void {
  const answer = kernel.core?.settleIn(host)
  if (answer !== 0) throw new Error(`the page's process did not settle in: ${answer}`)
  if (kernel.file(host, FIRST_FREE) === NONE) throw new Error("nobody finds the root directory")
}
const FIRST_FREE = 3
/** Whoever is stopped in a change still has the lock, and gives nothing back. Any other start that failed gives its blocks back. */
function tryStart(kernel: Scheduler, slot: number, request: Uint8Array, isFirst: boolean): number {
  const starting = new StartingInRust(
    { kernel, forNotes: selectedCore(kernel) },
    slot,
    request,
    isFirst,
  )
  try {
    return starting.begin()
  } finally {
    if (!kernel.mutex.held()) starting.giveUp()
  }
}
/** The program must begin as a child of the caller. An errno would leave changes behind that look like a start. */
function start(h: Hand, request: Uint8Array, isFirst = false): void {
  const { kernel } = h.world
  const pid = tryStart(kernel, h.task.slot, request, isFirst)
  const slot = pid > 0 ? kernel.find(pid) : NONE
  if (slot === NONE || kernel.proc(slot, P.Parent) !== h.task.slot)
    throw new Error(`the program was not started: ${pid}`)
  if (isFirst && kernel.words[G.First] !== slot + 1)
    throw new Error(`slot ${slot} did not become the first process`)
}
function begins({ task: { slot }, world: { kernel, words } }: Hand): void {
  completed(selectedCore(kernel).hasBegun(slot), "say that the program has begun")
  if (words[APP_BASE + App.Begins] !== 0) throw new Error("the program still begins")
}
const hasRoot = (kernel: Scheduler, slot: number): boolean =>
  Array.from({ length: kernel.fdHigh(slot) }, (_, fd) => kernel.fdWord(slot, fd)).some(
    (word) => (word & FD_PREOPEN) !== 0,
  )
const PAGES: Readonly<Record<string, Stop>> = {
  "a process of the page": { call: (h) => createHost(h.world.kernel) },
  "the page's process begins in the root directory": {
    prepare: (h) => void (host = createHost(h.world.kernel)),
    call: settleIn,
  },
  "a program begins that has lost the root directory": {
    prepare: ({ task, world: { kernel } }) => {
      if (hasRoot(kernel, task.slot)) throw new Error("it has the root directory already")
    },
    call: ({ task, world: { kernel } }) => {
      const answer = selectedCore(kernel).openRoot(task.slot)
      if (answer !== 0) throw new Error(`no root directory: ${answer}`)
      if (!hasRoot(kernel, task.slot)) throw new Error("the program finds no root directory")
    },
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
    call: ({ world }) => world.jobs.retire(RESTING, world.kernel.restingSince(RESTING)),
  },
  "the page signals one process": {
    prepare: (h) => void childOf(h, h.task, OTHER),
    call: (h) => h.world.signals.kill(h.world.kernel.proc(theChild(h), P.Pid), Signal.CHLD),
    wakes: true,
  },
  "the page signals a group": {
    prepare: (h) => {
      const { pid } = childOf(h, h.task, OTHER)
      h.world.by.setGroup(h.task, pid, pid)
    },
    call: (h) => h.world.signals.killGroup(h.world.kernel.proc(theChild(h), P.Pid), Signal.INT),
    several: true,
    wakes: true,
  },
  // Rust puts the request into blocks of the page's process first.
  "start a program of the page": {
    prepare: (h) => void pipe(h),
    call: (h) => start(h, REQUEST),
    several: true,
  },
  "start a program of the page with a terminal": {
    prepare: (h) => {
      pipe(h)
      const terminal = makeTerminal(h.world.kernel)
      if (terminal !== 0) throw new Error(`expected the first terminal, got ${terminal}`)
    },
    call: (h) => start(h, WITH_TERMINAL),
    several: true,
  },
  "start process number 1 for the page": {
    prepare: (h) => void pipe(h),
    call: (h) => start(h, REQUEST, true),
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
    call: begins,
  },
  "be the first process": { call: (h) => h.world.programs.beFirst(h.task.slot) },
  "turn a system off": {
    prepare: system,
    call: (h) => h.world.processes.reboot(RebootCommand.POWER_OFF),
    several: true,
    wakes: true,
  },
  "stop a system": {
    prepare: system,
    call: (h) => h.world.processes.forceStop(),
    several: true,
    wakes: true,
  },
  "end all programs": {
    prepare: system,
    call: (h) => h.world.processes.endEverybody(),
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
