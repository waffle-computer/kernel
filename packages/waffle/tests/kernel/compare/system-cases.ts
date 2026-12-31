/** What the page asks for: its own process, the programs that it starts, the first process of a system, and the end of it all. */
import { makeTask } from "../../../kernel/worker/task/task.ts"
import { appCount, endApp } from "../apps/trees.ts"
import { tryCreateHost, startFor } from "../processes.ts"
import { RebootCommand } from "../../../core/control/boot-types.ts"
import { Signal } from "../../../kernel/abi/wire.ts"
import { packStart, type StartRequest } from "../../../kernel/worker/start-request.ts"
import {
  FD_PREOPEN,
  G,
  Job,
  MAX_TERMINALS,
  NONE,
  P,
  PROC_BASE,
  Signal as KernelSignal,
  W,
  WORKER_BASE,
  WorkerState,
} from "../../../kernel/tables/layout.ts"
import { hasBegun } from "../core.ts"
import { isBeginning } from "../../../kernel/tables/apps.ts"
import { comparisonKernel, completed } from "../host-reply.ts"
import { MaskChange } from "../../../kernel/tables/process.ts"
import { makeTerminal } from "../core/page-terminals.ts"
import { newWorker, OTHER, WORKER } from "../world.ts"
import { as, type Cases, joined, childOf, mask, open, pipe } from "./case.ts"
import type { Answer, Program } from "./program.ts"

const [NOBODY, NOT_A_SIGNAL, FIRST_TERMINAL, ROOT_FD] = [9999, 77, 0, 3] as const
const STATUS = 5 << 8

const host = (p: Program): number => tryCreateHost(p.kernel, WORKER)
function fillAll(call: () => number): void {
  while (call() >= 0);
}
const severalPipes = (p: Program, count = 3): Answer => {
  const made = p.world.processes.pipes(p.task.slot, count)
  if (typeof made === "number") return made
  return made.flat().reduce((all, fd) => all * 100 + fd, 0)
}
const isPage = (p: Program): void => p.setProcessWord(p.task.slot, P.IsPage, 1)
/** A Worker that nobody plays has had nothing to do since the use with this number. */
const [RESTING, SINCE] = [20, 5] as const
function rests({ world: { words } }: Program): void {
  words[WORKER_BASE + RESTING * W.WORDS + W.State] = WorkerState.Idle
  words[WORKER_BASE + RESTING * W.WORDS + W.Used] = SINCE
}
const endResting = ({ world }: Program, stamp: number = SINCE): Answer =>
  Number(world.jobs.retire(RESTING, stamp))
const HOSTS: Cases = {
  "a process of the page": { call: host },
  "a process of the page for a user": { call: (p) => tryCreateHost(p.kernel, WORKER, 1000, 100) },
  "several pipes of the page": { prepare: isPage, call: severalPipes },
  "no pipe of the page": { prepare: isPage, call: (p) => severalPipes(p, 0) },
  "several pipes with room for one": {
    prepare: (p) => {
      isPage(p)
      while (typeof p.world.processes.pipes(p.task.slot, 1) !== "number");
      for (const fd of [0, 1]) p.world.processes.close(p.task.slot, fd)
    },
    call: severalPipes,
  },
  "end a Worker that rests": { prepare: rests, call: endResting },
  "end a Worker that has had something to do": {
    prepare: rests,
    call: (p) => endResting(p, SINCE - 1),
  },
  "end a Worker that holds a process": {
    prepare: (p) => {
      rests(p)
      p.setProcessWord(childOf(p).slot, P.Worker, RESTING)
    },
    call: endResting,
  },
  "end a Worker that is busy": {
    prepare: (p) => {
      rests(p)
      p.world.words[WORKER_BASE + RESTING * W.WORDS + W.State] = WorkerState.Busy
    },
    call: (p) => endResting(p),
  },
  "end a Worker that has programs": {
    prepare: (p) => {
      rests(p)
      p.world.words[WORKER_BASE + RESTING * W.WORDS + W.Load] = 1
    },
    call: (p) => endResting(p),
  },
  "a process of the page when all rows are taken": {
    prepare: (p) => fillAll(() => host(p)),
    call: host,
  },
}

const group = (p: Program): void => {
  const [first] = [childOf(p), childOf(p), childOf(p)]
  for (const { pid } of p.children.slice(0, 2)) p.call("setpgid", pid, first!.pid)
}
const signaled =
  (signal: number) =>
  (p: Program): number =>
    p.signalGroup(p.children[0]?.pid ?? NOBODY, signal)
const GROUPS: Cases = {
  // One after the other, as when a program does it.
  "the page signals a group": { isInPieces: true, prepare: group, call: signaled(Signal.INT) },
  "the page asks for a group": { prepare: group, call: signaled(0) },
  "the page signals nobody": { call: signaled(Signal.INT) },
  "the page stops a group": {
    isInPieces: true,
    prepare: group,
    call: signaled(KernelSignal.TSTP),
  },
}

const first = (p: Program): number => p.world.programs.tryBeFirst(p.task.slot)
const off = (p: Program): number => p.world.processes.reboot(RebootCommand.POWER_OFF)
const stop = ({ world }: Program): void => world.processes.forceStop()
const endAll = ({ world }: Program): void => world.processes.endEverybody()
/** The first process and some children, one of which holds all back. */
function system(p: Program): void {
  p.world.programs.beFirst(p.task.slot)
  childOf(p)
  as(p, childOf(p), () => mask(p, MaskChange.Block, Signal.TERM, Signal.INT))
  p.end(childOf(p).slot, STATUS)
}
const SYSTEMS: Cases = {
  "be the first process": { call: first },
  "be the first process when there is one": {
    prepare: (p) => p.world.programs.beFirst(childOf(p).slot),
    call: first,
  },
  "restart a system": {
    prepare: system,
    call: (p) => p.world.processes.reboot(RebootCommand.AUTOBOOT),
  },
  "halt a system": {
    prepare: system,
    call: (p) => p.world.processes.reboot(RebootCommand.HALT_SYSTEM),
  },
  "turn a system off": { prepare: system, call: off },
  "turn a system off twice": {
    prepare: (p) => {
      system(p)
      off(p)
    },
    call: off,
  },
  "turn off what is no system": { call: off },
  "do something with a system that there is not": {
    prepare: system,
    call: (p) => p.world.processes.reboot(0),
  },
  "a program restarts the system": {
    prepare: system,
    call: (p) => p.call("reboot", RebootCommand.AUTOBOOT),
  },
  "another program turns the system off": {
    prepare: (p) => {
      system(p)
      p.as(p.children[0]!)
    },
    call: (p) => p.call("reboot", RebootCommand.POWER_OFF),
  },
  "a program does what is none of the commands": {
    prepare: system,
    call: (p) => [p.call("reboot", 0), p.call("reboot", -1)].join(),
  },
  "a program turns off what is no system": {
    call: (p) => p.call("reboot", RebootCommand.POWER_OFF),
  },
  "stop a system": { prepare: system, call: stop },
  "stop programs without a system": { prepare: childOf, call: stop },
  "stop a system that is over": {
    prepare: (p) => {
      system(p)
      p.world.words[G.Over] = 1
    },
    call: stop,
  },
  "end all programs": { prepare: system, call: endAll },
}

/** The caller is the page's process, so it has the root directory at 3. */
function page(p: Program): void {
  pipe(p)
  open(p, "/etc/passwd")
  open(p, "/etc")
  p.world.words[PROC_BASE + p.task.slot * P.WORDS + P.Fds + ROOT_FD]! |= FD_PREOPEN
}
/** The page has a terminal too, which belongs to no session yet. */
function withTerminal(p: Program): void {
  page(p)
  makeTerminal(p.kernel)
}
const REQUEST: StartRequest = {
  path: "bin/é",
  argv: ["é", "", "two words"],
  env: { A: "1", B: "" },
  cwd: "/home/ü",
  uid: 1000,
  gid: 100,
  descriptors: [0, NONE, 2],
}
const start = (p: Program, more: Partial<StartRequest> = {}): number =>
  startFor(p.kernel, p.task.slot, packStart({ ...REQUEST, ...more }))
const startFirstWith = (p: Program, more: Partial<StartRequest> = {}): number =>
  startFor(p.kernel, p.task.slot, packStart({ ...REQUEST, ...more }), true)
const startsFirst = (p: Program): number => startFirstWith(p)
/** An app of three processes. Answers its number. */
function app(p: Program): number {
  page(p)
  const pid = start(p)
  p.as(makeTask(p.kernel.find(pid), pid))
  for (let i = 0; i < 2; i++) childOf(p)
  p.as(0)
  return pid
}
const APP = { pid: 0 }
const withApp = (p: Program): void => void (APP.pid = app(p))
/** The program that the page has started runs from now on. */
function begins({ kernel }: Program, slot: number): void {
  const { core } = kernel
  if (!core) return hasBegun(comparisonKernel(kernel), slot)
  completed(core.hasBegun(slot), "say that the app has begun")
  if (isBeginning(kernel, slot)) throw new Error(`the app in slot ${slot} has not begun`)
}
const APPS: Cases = {
  // Rust puts the request into blocks of the page's process first. Those are free again when that process ends.
  "start a program": { isInPieces: true, prepare: page, call: (p) => start(p) },
  "start a program in a Worker that has nothing to do": {
    isInPieces: true,
    prepare: (p) => {
      page(p)
      const { jobs } = newWorker(p.kernel.memory, p.world.at, OTHER, p.world.tasks)
      jobs.begin()
      jobs.addModule(0, Job.Begin)
    },
    call: (p) => start(p),
  },
  "start process number 1": { isInPieces: true, prepare: page, call: startsFirst },
  "start process number 1 when there is one": {
    isInPieces: true,
    prepare: (p) => {
      page(p)
      startsFirst(p)
    },
    call: startsFirst,
  },
  "start process number 1 with a descriptor that is not there": {
    isInPieces: true,
    prepare: page,
    call: (p) => startFirstWith(p, { descriptors: [99, NONE, NONE] }),
  },
  "start a program after process number 1": {
    isInPieces: true,
    prepare: (p) => {
      page(p)
      startsFirst(p)
    },
    call: (p) => start(p),
  },
  "start a program with another gateway than the page's": {
    isInPieces: true,
    prepare: (p) => {
      page(p)
      p.setProcessWord(p.task.slot, P.Gateway, 5)
    },
    call: (p) => start(p, { gateway: 77 }),
  },
  "start a program with nothing": {
    isInPieces: true,
    call: (p) => start(p, { descriptors: [NONE, NONE, NONE] }),
  },
  "start a program with one pipe twice": {
    isInPieces: true,
    prepare: page,
    call: (p) => start(p, { descriptors: [1, 1, 1] }),
  },
  "start a program with a descriptor that is not there": {
    isInPieces: true,
    prepare: page,
    call: (p) => start(p, { descriptors: [99, NONE, NONE] }),
  },
  "start a program with a long request": {
    isInPieces: true,
    prepare: page,
    call: (p) => start(p, { argv: ["x".repeat(20_000)] }),
  },
  "start a program when all rows are taken": {
    isInPieces: true,
    prepare: (p) => {
      page(p)
      fillAll(() => host(p))
    },
    call: (p) => start(p),
  },
  "start a program when there are too many": {
    isInPieces: true,
    prepare: (p) => {
      page(p)
      fillAll(() => start(p))
    },
    call: (p) => start(p),
  },
  "start a program after the system": {
    isInPieces: true,
    prepare: (p) => {
      page(p)
      p.world.words[G.Over] = 1
    },
    call: (p) => start(p),
  },
  "signal an app": { prepare: withApp, call: (p) => endApp(p.kernel, APP.pid, Signal.TERM) },
  "ask for an app": { prepare: withApp, call: (p) => endApp(p.kernel, APP.pid, 0) },
  "signal an app that is not there": {
    prepare: withApp,
    call: (p) => endApp(p.kernel, NOBODY, Signal.TERM),
  },
  "signal no app": { prepare: withApp, call: (p) => endApp(p.kernel, 0, Signal.TERM) },
  "send an app a signal that there is not": {
    prepare: withApp,
    call: (p) => endApp(p.kernel, APP.pid, NOT_A_SIGNAL),
  },
  "count an app": {
    prepare: withApp,
    call: (p) => [APP.pid, NOBODY, 0].map((one) => appCount(p.kernel, one)).join(),
  },
  "count an app when some have ended": {
    prepare: (p) => {
      withApp(p)
      p.end(p.children[0]!.slot, STATUS)
    },
    call: (p) => appCount(p.kernel, APP.pid),
  },
  "the program of an app has begun": {
    prepare: withApp,
    call: (p) => begins(p, p.kernel.find(APP.pid)),
  },
  "start a program with a terminal": {
    isInPieces: true,
    prepare: withTerminal,
    call: (p) => start(p, { terminal: FIRST_TERMINAL }),
  },
  "start a program with a terminal that another one has": {
    isInPieces: true,
    prepare: (p) => {
      withTerminal(p)
      start(p, { terminal: FIRST_TERMINAL })
    },
    call: (p) => start(p, { terminal: FIRST_TERMINAL }),
  },
  "start a program with a terminal that is not there": {
    isInPieces: true,
    prepare: withTerminal,
    call: (p) => start(p, { terminal: FIRST_TERMINAL + 1 }),
  },
  "start a program with a terminal that there can't be": {
    isInPieces: true,
    prepare: withTerminal,
    call: (p) => start(p, { terminal: MAX_TERMINALS }),
  },
}

/** `struct sysinfo`. What it says is in `core/repaired.ts`, because TypeScript leaves some of it out. */
const INFO_BYTES = 64
const OUTSIDE = { at: -8, length: INFO_BYTES } as const
const INFO: Cases = {
  "ask about the system with a wrong record": {
    call: (p) =>
      [
        p.call("sysinfo", INFO_BYTES - 1),
        p.call("sysinfo", INFO_BYTES + 1),
        p.call("sysinfo", OUTSIDE),
      ].join(),
  },
}

export const SYSTEM_CASES: Cases = joined(INFO, HOSTS, GROUPS, SYSTEMS, APPS)
