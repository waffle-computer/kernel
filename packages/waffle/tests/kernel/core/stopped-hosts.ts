/** What a Worker asks the kernel for itself, and what the page asks, for `stopped.ts`: no program makes these calls. */
import { RebootCommand } from "../../../core/control/boot-types.ts"
import { App, APP_BASE } from "../../../kernel/core-ts/terminals/kernel/rows.ts"
import { Master } from "../../../kernel/core-ts/terminals/kernel/tty.ts"
import { packStart, type StartRequest } from "../../../kernel/worker/start-request.ts"
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import type { Stop } from "../../../../../lab/combined/core/stops.ts"
import {
  Disposition,
  endApp,
  endEverybody,
  forceStop,
  hasBegun,
  Job,
  MaskChange,
  NONE,
  P,
  ProcState,
  Signal,
  startFor,
} from "../core.ts"
import { OTHER } from "../world.ts"
import { joinApp, pipe, takeSignal } from "./programs.ts"
import { childOf, thread } from "./relatives.ts"
import { terminalsOf } from "./with-terminals.ts"

const [HELD, OTHERS] = [1 << Signal.INT, 1 << Signal.PIPE] as const
const NEXT = { path: "/bin/next", args: new Uint8Array(3), name: "next" }
const START = { kind: Job.Exec, module: 0, block: 0, value: 0, bytes: 0, arena: 0, from: 0 }

/** The caller handles SIGINT, and one has come. */
function isSignaled({ task, world: { kernel } }: Hand): void {
  kernel.dispose(task.slot, Signal.INT, Disposition.Handle, false)
  kernel.kill(task.pid, Signal.INT)
}
/** Another thread of the caller has started a program, and the caller has still to leave. */
function goesOn(h: Hand): void {
  const { kernel } = h.world
  const slot = thread(h, h.task, true)
  kernel.replace(slot, START, NEXT)
  kernel.end(slot, 0)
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
    prepare: (h) => h.world.kernel.critical(h.task.slot, 1),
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
  "give a signal back": {
    prepare: goesOn,
    call: (h) => h.world.kernel.giveBack(h.task.slot, Signal.INT),
  },
  "say again that a thread was woken": { call: (h) => h.world.kernel.wakeAgain(h.task.slot) },
  "the last thread of a stopped program stands still": {
    prepare: (h) => {
      const { kernel } = h.world
      const { slot, pid } = childOf(h, h.task, OTHER)
      kernel.setRunning(slot, true)
      kernel.kill(pid, Signal.STOP)
      kernel.setRunning(slot, false)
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
const PROGRAM: StartRequest = {
  path: "/bin/tool",
  argv: ["tool"],
  env: {},
  cwd: "/",
  uid: 1000,
  gid: 100,
  descriptors: [0, NONE, NONE],
}
const REQUEST = packStart(PROGRAM)
const WITH_TERMINAL = packStart({ ...PROGRAM, terminal: 0 })
const system = (h: Hand): void => {
  h.world.kernel.beFirst(h.task.slot)
  childOf(h, h.task, OTHER)
}
/** An app of the caller and of one that lives in another Worker. */
function app(h: Hand): number {
  joinApp(h)
  childOf(h, h.task, OTHER)
  h.world.words[APP_BASE + App.Begins] = 1
  return h.task.pid
}
const PAGES: Readonly<Record<string, Stop>> = {
  "a process of the page": { call: (h) => h.world.kernel.createHost(OTHER) },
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
      const { kernel } = h.world
      pipe(h)
      kernel.update(() => terminalsOf(kernel).create(Master.PAGE, 24, 80))
    },
    call: (h) => startFor(h.world.kernel, h.task.slot, WITH_TERMINAL),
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
  "be the first process": { call: (h) => h.world.kernel.beFirst(h.task.slot) },
  "turn a system off": {
    prepare: system,
    call: (h) => h.world.kernel.reboot(RebootCommand.POWER_OFF),
    several: true,
    wakes: true,
  },
  // In TypeScript the page has the lock when it calls these two. In Rust they take it by themselves.
  "stop a system": {
    prepare: system,
    call: ({ world: { kernel } }) =>
      kernel.core?.forceStop() ?? kernel.update(() => forceStop(kernel)),
    several: true,
    wakes: true,
  },
  "end all programs": {
    prepare: system,
    call: ({ world: { kernel } }) =>
      kernel.core?.endEverybody() ?? kernel.update(() => endEverybody(kernel)),
    several: true,
    wakes: true,
  },
}
export const HOST_STOPS: Readonly<Record<string, Stop>> = { ...MASKS, ...PAGES }
