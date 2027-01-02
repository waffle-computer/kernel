/** A host whose module doesn't know a call hears that at once. No answer of it can look like a result. */
import { expect, test } from "bun:test"
import { HostCalls } from "../../../kernel/core/host-calls.ts"
import { Answer } from "../../../kernel/core/shared-numbers.ts"
import { KernelError } from "../../../kernel/tables/kernel-error.ts"
import { Errno, Signal } from "../../../kernel/tables/layout.ts"
import { WaitFor } from "../../../kernel/tables/process.ts"

const SLOT = 1
const NOTHING_FOR = () => Answer.NOT_HERE

/** The answer of `wait_into` is an address, and there it says the same. */
class Unknowing extends HostCalls {
  abandoned = 0
  lookAfter(): void {}
  fileOver(): void {}
  told = () => 0
  readonly kernel = {
    fork: NOTHING_FOR,
    give_pages_back: () => 0,
    end: NOTHING_FOR,
    condemn: NOTHING_FOR,
    kill: NOTHING_FOR,
    signal_group: NOTHING_FOR,
    end_app: NOTHING_FOR,
    app_count: NOTHING_FOR,
    force_stop: NOTHING_FOR,
    prepare_exec: NOTHING_FOR,
    close_program: NOTHING_FOR,
    close: NOTHING_FOR,
    mount: NOTHING_FOR,
    sweep: NOTHING_FOR,
    wait_into: () => 0,
    abandon: () => void this.abandoned++,
  }
  readonly more = 0
  readonly worker = 0
  protected readonly words = Int32Array.of(Answer.NOT_HERE, 0, 0)
  readonly stage = new Uint8Array(1024)
  protected readonly around = { awaitLock() {}, parkedAt: 0 }
}

type Call = (host: Unknowing) => unknown
const CALLS: Readonly<Record<string, Call>> = {
  fork: (host) => host.fork(SLOT),
  end: (host) => host.end(SLOT, 0),
  condemn: (host) => host.condemn(SLOT),
  kill: (host) => host.kill(SLOT, SLOT, Signal.HUP),
  signal_group: (host) => host.signalGroup(SLOT, Signal.HUP),
  end_app: (host) => host.endApp(SLOT, Signal.KILL),
  app_count: (host) => host.appCount(SLOT),
  force_stop: (host) => host.forceStop(),
  prepare_exec: (host) => host.prepareExec(SLOT),
  close_program: (host) => host.closeProgram(SLOT),
  close: (host) => host.close(SLOT, 0),
  mount: (host) => host.mount("/place", 0, 0),
  sweep: (host) => host.sweep(),
  wait_into: (host) => host.wait(SLOT, WaitFor.Any, 0, 0),
}

test.each(Object.entries(CALLS))("a module that has no %s says so", (name, call) => {
  const host = new Unknowing()
  try {
    call(host)
  } catch (error) {
    expect(error).toBeInstanceOf(KernelError)
    expect(error).toMatchObject({ errno: Errno.IO })
    expect(String(error)).toContain(`: ${name}:`)
    return
  }
  throw new Error("the call has an answer")
})
