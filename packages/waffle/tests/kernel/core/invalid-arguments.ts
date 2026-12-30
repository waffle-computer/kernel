/** The bridge chooses these arguments itself. Exercise the module directly as well as through its callers. */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import type { PartResult } from "../../../../../lab/combined/core/parts.ts"
import { Clock, SignalMode } from "../../../kernel/abi/wire.ts"
import { SPACE_CHILD_STOP, SPACE_CHILD_WAIT } from "../../../kernel/abi/process.ts"
import { JobFor } from "../../../kernel/core/shared-numbers.ts"
import { sharedNow } from "../../../store/clock.ts"
import { copyOf, differences, tablesOf } from "../compared-tables.ts"
import { Errno, F, FileKind, G, Job, NONE, P, Signal } from "../../../kernel/tables/layout.ts"
import { RustCore } from "../core.ts"
import { OTHER } from "../world.ts"
import { eventsOf } from "./eventful.ts"
import { signal } from "./programs.ts"
import { NEXT, START } from "./relatives.ts"
import { WatchProgram } from "./watching-program.ts"

const UNKNOWN: number = -1

function unchanged(h: Hand, what: string, act: () => void): void {
  const tables = tablesOf(h.world)
  const before = copyOf(tables)
  act()
  h.equal(what, differences(before, tables, true).join(", "), "")
}

function signals(h: Hand, core: RustCore): void {
  const { dispose } = core.kernel
  if (typeof dispose !== "function") throw new Error("missing dispose")
  const { slot } = h.task
  for (const mode of [SignalMode.IGNORE, SignalMode.DEFAULT, SignalMode.HANDLE]) {
    const flags = mode === SignalMode.DEFAULT ? SPACE_CHILD_WAIT : SPACE_CHILD_STOP
    h.equal("set disposition", signal(h, Signal.CHLD, mode | flags), 0)
    h.equal("disposition", signal(h, Signal.CHLD, SignalMode.QUERY), mode)
    h.equal("wait", h.world.kernel.proc(slot, P.NoChildWait), Number(flags === SPACE_CHILD_WAIT))
    h.equal("stop", h.world.kernel.proc(slot, P.NoChildStop), Number(flags === SPACE_CHILD_STOP))
  }
  unchanged(h, "signal masks and child flags", () => {
    h.equal("bad mode", signal(h, Signal.CHLD, UNKNOWN), -Errno.INVAL)
    h.equal("bad disposition", dispose(core.caller(slot), Signal.CHLD, UNKNOWN), -Errno.INVAL)
  })
}

function objects(h: Hand, core: RustCore): void {
  const { make } = core.kernel
  if (typeof make !== "function") throw new Error("missing make")
  eventsOf(h.world)
  const program = new WatchProgram(h)
  unchanged(h, "descriptors and object rows", () => {
    for (const kind of [UNKNOWN, FileKind.Regular])
      h.equal("bad object kind", make(core.caller(h.task.slot), kind, 0, 0), -Errno.INVAL)
    h.equal("bad flags", program.eventfd(0, UNKNOWN), -Errno.INVAL)
  })
  h.equal("event", program.eventfd(0), 0)
  h.equal("timer", program.timerfd(Clock.MONOTONIC), 1)
  h.equal("signals", program.signalfd(NONE, 0n), 2)
  h.equal("epoll", program.epoll(), 3)
  h.equal("watches", program.inotify(), 4)
  h.equal("process", program.pidfd(h.task.pid), 5)
}

function refused(h: Hand, name: string, act: () => unknown): void {
  try {
    act()
    h.wrong.push(`${name} accepted a bad job`)
  } catch (error) {
    if (!(error instanceof RangeError)) h.wrong.push(`${name} got ${String(error)}`)
  }
}

function jobs(h: Hand, core: RustCore): void {
  const { send_job, replace, add_program } = core.kernel
  if (
    typeof send_job !== "function" ||
    typeof replace !== "function" ||
    typeof add_program !== "function"
  )
    throw new Error("missing job exports")
  const { slot } = h.task
  const caller = core.caller(slot)
  const before = h.world.words[G.Blocks]!
  const bytes = 1
  const block = core.reserve(slot, bytes)
  if (block < 0) throw new Error("cannot reserve a job block")
  const job = { ...START, kind: UNKNOWN, block, bytes }
  const args = [job.kind, job.module, block, job.value, bytes, job.arena, job.from]
  unchanged(h, "job, process and program knowledge", () => {
    h.equal("send", send_job(caller, OTHER, sharedNow(), ...args), -Errno.INVAL)
    h.equal("replace", replace(caller, OTHER, ...args, 0, 0), -Errno.INVAL)
    h.equal("add", add_program(caller, job.module, UNKNOWN), -Errno.INVAL)
    refused(h, "send", () => core.sendJob(slot, OTHER, job))
    refused(h, "replace", () => core.replace(slot, OTHER, job, NEXT))
    refused(h, "add", () => core.addProgram(job.module, UNKNOWN))
  })
  h.equal("still reserved", h.world.words[G.Blocks], before + 1)
  core.releaseBlocks(block, bytes)
  h.equal("released", h.world.words[G.Blocks], before)
  h.world.jobs.begin()
  const resume = { ...START, kind: Job.Resume }
  h.equal("no idle worker", core.sendJob(slot, JobFor.IDLE, resume), false)
  h.equal("queued", core.sendJob(slot, JobFor.ANYBODY, resume), true)
  h.equal("unknown program", core.nextJob(true), NONE)
  h.world.jobs.addModule(resume.module, Job.Resume)
  h.equal("can resume", core.nextJob(true), slot)
  h.world.jobs.finishJob(slot)
}

function handles(h: Hand, core: RustCore): void {
  h.addProc()
  h.equal("open proc", h.open("/proc/self/stat"), 0)
  h.equal("open file", h.open("/open/a"), 1)
  const computed = h.row(0, F.Target)
  const stored = h.row(1, F.Target)
  // Row addresses are masked. A number beyond the table must not borrow a live row.
  const span = 2 ** Math.ceil(Math.log2(h.world.at.handles))
  h.equal("past last handle", core.textOf(computed + span), -Errno.BADF)
  h.equal("past last program", core.openedProgram(h.task.slot, stored + span), -Errno.BADF)
  h.equal("program from proc", core.openedProgram(h.task.slot, computed), -Errno.BADF)
  h.equal("missing handle", core.textOf(0), -Errno.BADF)
  h.equal("ordinary file", core.textOf(stored), -Errno.BADF)
  h.equal("proc file", core.textOf(computed) instanceof Uint8Array, true)
}

function mounts(h: Hand, core: RustCore): void {
  h.addProc()
  const { by, root } = h.world
  const cwd = `/proc/${h.task.pid}/cwd`
  const folder = "/open/target"
  root.mkdir(folder)
  h.equal("enter", by.chdir(h.task, folder), 0)
  root.mount(folder)
  unchanged(h, "hidden directory", () => {
    h.equal("hidden", core.tryMount(cwd, 0o755, 1), -Errno.BUSY)
  })
  h.equal("unmount", core.tryUnmount(folder), 0)
  root.rmdir(folder)
  unchanged(h, "removed directory", () => {
    h.equal("removed", core.tryMount(cwd, 0o755, 1), -Errno.NOENT)
  })
}

export function invalidArguments(): PartResult {
  const bad: string[] = []
  for (const check of [signals, objects, handles, mounts, jobs]) {
    const h = new Hand(false)
    const { core } = h.world.kernel
    if (!(core instanceof RustCore)) throw new Error("expected the Rust core")
    check(h, core)
    bad.push(...h.wrong)
  }
  return { text: "signal modes, object kinds, handles, mount targets and jobs", bad }
}
