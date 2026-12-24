/** What the page asks for: its own process, the programs that it starts, the first process of a system, and the end of it all. */
import { RebootCommand } from "../../../core/control/boot-types.ts"
import { Signal } from "../../../kernel/abi/wire.ts"
import { packStart, type StartRequest } from "../../../kernel/worker/start-request.ts"
import {
  appCount,
  endApp,
  endEverybody,
  FD_PREOPEN,
  forceStop,
  G,
  hasBegun,
  Job,
  MaskChange,
  MAX_TERMINALS,
  NONE,
  P,
  PROC_BASE,
  Signal as KernelSignal,
  startFor,
  Task,
} from "../core.ts"
import { Master } from "../../../kernel/core-ts/terminals/kernel/tty.ts"
import { terminalsOf } from "../core/with-terminals.ts"
import { newWorker, OTHER, WORKER } from "../world.ts"
import { as, type Cases, childOf, mask, open, pipe } from "./case.ts"
import type { Program } from "./program.ts"

const [NOBODY, NOT_A_SIGNAL, FIRST_TERMINAL, ROOT_FD] = [9999, 77, 0, 3] as const
const STATUS = 5 << 8

const host = (p: Program): number => p.kernel.createHost(WORKER)
function fillAll(call: () => number): void {
  while (call() >= 0);
}
const HOSTS: Cases = {
  "a process of the page": { call: host },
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
    p.kernel.killGroup(p.children[0]?.pid ?? NOBODY, signal)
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

const first = (p: Program): number => p.kernel.beFirst(p.task.slot)
const off = (p: Program): number => p.kernel.reboot(RebootCommand.POWER_OFF)
/** These two run with the lock in TypeScript, and take it by themselves in Rust. */
const stop = ({ kernel }: Program): void =>
  void (kernel.core?.forceStop() ?? kernel.update(() => forceStop(kernel)))
const endAll = ({ kernel }: Program): void =>
  void (kernel.core?.endEverybody() ?? kernel.update(() => endEverybody(kernel)))
/** The first process and some children, one of which holds all back. */
function system(p: Program): void {
  first(p)
  childOf(p)
  as(p, childOf(p), () => mask(p, MaskChange.Block, Signal.TERM, Signal.INT))
  p.kernel.end(childOf(p).slot, STATUS)
}
const SYSTEMS: Cases = {
  "be the first process": { call: first },
  "be the first process when there is one": {
    prepare: (p) => p.kernel.beFirst(childOf(p).slot),
    call: first,
  },
  "restart a system": {
    prepare: system,
    call: (p) => p.kernel.reboot(RebootCommand.AUTOBOOT),
  },
  "halt a system": {
    prepare: system,
    call: (p) => p.kernel.reboot(RebootCommand.HALT_SYSTEM),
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
    call: (p) => p.kernel.reboot(0),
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
  p.kernel.update(() => terminalsOf(p.kernel).create(Master.PAGE, 24, 80))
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
/** An app of three processes. Answers its number. */
function app(p: Program): number {
  page(p)
  const pid = start(p)
  p.as(new Task(p.kernel.find(pid), pid))
  for (let i = 0; i < 2; i++) childOf(p)
  p.as(0)
  return pid
}
const APP = { pid: 0 }
const withApp = (p: Program): void => void (APP.pid = app(p))
const APPS: Cases = {
  // Rust puts the request into blocks of the page's process first. Those are free again when that process ends.
  "start a program": { isInPieces: true, prepare: page, call: (p) => start(p) },
  "start a program in a Worker that has nothing to do": {
    isInPieces: true,
    prepare: (p) => {
      page(p)
      const { kernel } = newWorker(p.kernel.memory, p.world.at, OTHER, p.world.tasks)
      kernel.begin()
      kernel.addModule(0, Job.Begin)
    },
    call: (p) => start(p),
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
      p.kernel.end(p.children[0]!.slot, STATUS)
    },
    call: (p) => appCount(p.kernel, APP.pid),
  },
  "the program of an app has begun": {
    prepare: withApp,
    call: (p) => hasBegun(p.kernel, p.kernel.find(APP.pid)),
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

export const SYSTEM_CASES: Cases = { ...HOSTS, ...GROUPS, ...SYSTEMS, ...APPS }
