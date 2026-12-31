import type { WorkerKernel } from "../../../../kernel/worker/task/binding.ts"
import { MaskChange, WaitEvent, WaitFor } from "../../../../kernel/tables/process.ts"
import {
  P,
  Signal,
  THREAD_OVER,
  WOULD_BLOCK,
  exited,
  signaled,
} from "../../../../kernel/tables/layout.ts"
import type { Context } from "../../threads.ts"
import { type Host, hostOf } from "../host.ts"
import { maskOf, type SignalCalls, signalCallsFor } from "../mask/calls.ts"
import { isStopped, noteCalls, processWord, type Tables, untilWoken } from "../tables.ts"
import {
  CAUGHT,
  CHILD,
  extra,
  type Family,
  How,
  INIT,
  inGroup,
  N,
  News,
  Orphan,
  PARENT,
  separateReports,
  slotOf,
} from "./plan.ts"

type Run = Context<Family>
/** A message for each completed call that the program has to join. */
function joined({ receive }: Run, count = 1): Promise<void> {
  return new Promise((resolve) =>
    receive(() => {
      if (--count === 0) resolve()
    }),
  )
}

export class Program {
  private readonly signals: SignalCalls
  private readonly host: Host
  private readonly kernel: WorkerKernel
  private readonly slot: number
  private readonly pids: Int32Array
  private hasHandled = false
  constructor(
    private readonly run: Run,
    tables: Tables,
  ) {
    const { me, plan } = run
    this.kernel = tables.kernel
    this.host = hostOf(this.kernel)
    this.pids = new Int32Array(run.memories[1]!)
    this.slot = slotOf(me)
    const helper = plan.how === How.THREAD && me === extra(plan)
    this.signals = signalCallsFor(tables, this.slot, helper ? slotOf(CHILD) : this.slot)
  }
  private pid(actor: number): number {
    return this.pids[actor]!
  }
  private wait(which: WaitFor, who: number, hang = true, events = WaitEvent.Ended): number {
    const {
      kernel,
      slot,
      run: { note },
    } = this
    const out = new Int32Array(2)
    const id = which === WaitFor.Any ? 0 : this.pid(who)
    for (;;) {
      note(N.ASKS, which, id, hang ? events : -events)
      const answer = this.host.wait(slot, which, id, hang, out, false, events)
      note(N.ANSWER, answer, out[0], out[1])
      if (answer !== WOULD_BLOCK) return answer || out[0]!
      if (!hang) return answer
      untilWoken(kernel, slot)
    }
  }
  private send(signal: Signal, group = false): void {
    const { note } = this.run
    const pid = this.pid(CHILD)
    note(N.SEND, signal)
    const answer = group ? this.host.killGroup(pid, signal) : this.signals.kill(pid, signal)
    note(N.SENT, signal, answer)
  }
  private handle(): boolean {
    const signal = this.signals.claim()
    this.hasHandled ||= signal !== 0
    if (signal) this.run.note(N.HANDLED, signal)
    return false
  }
  private unblock(signal: number): void {
    this.run.note(N.UNBLOCK, signal)
    this.signals.change(MaskChange.Unblock, maskOf(signal), () => this.handle())
  }
  private end(status: number): void {
    this.run.note(N.ENDS, status)
    this.host.end(this.slot, status)
    this.run.note(N.GONE)
  }

  first(): void {
    const { plan, pause, post } = this.run
    for (let i = 0; i < plan.delay; i++) pause()
    switch (plan.how) {
      case How.EXIT:
      case How.LOST:
        break
      case How.THREAD:
        this.send(CAUGHT)
        post(CHILD, null)
        break
      case How.SIGNAL:
      case How.GROUP:
        this.send(Signal.QUIT, plan.how === How.GROUP)
        break
      case How.STOP:
        this.send(Signal.STOP)
        post(CHILD, null)
    }
    if (plan.orphan === Orphan.ENDED) {
      this.wait(WaitFor.Any, INIT)
      post(PARENT, null)
    }
    this.wait(WaitFor.Pid, PARENT)
    if (plan.orphan === Orphan.LIVE) {
      post(extra(plan), null)
      this.wait(WaitFor.Any, INIT)
    }
    this.wait(WaitFor.Any, INIT)
    this.end(exited(0))
  }

  private waitForChange(event: WaitEvent): void {
    this.wait(WaitFor.Pid, CHILD, true, event)
    this.wait(WaitFor.Pid, CHILD, false, event)
    if (separateReports(this.run.plan)) this.handle()
  }

  async parent(): Promise<void> {
    const { plan, pause, post } = this.run
    for (let i = 0; i < plan.before; i++) pause()
    if (plan.orphan !== Orphan.NONE) this.wait(WaitFor.Pid, extra(plan), false)
    if (plan.how === How.STOP) {
      this.waitForChange(WaitEvent.Stopped)
      await joined(this.run)
      this.send(Signal.CONT)
      this.waitForChange(WaitEvent.Continued)
      post(CHILD, null)
    }
    const target = plan.which === WaitFor.Pid ? extra(plan) - 1 : CHILD
    if (plan.poll) {
      this.wait(WaitFor.Pid, CHILD, false, WaitEvent.Stopped)
      this.wait(plan.which, target, false)
    }
    this.wait(plan.which, target)
    // One more than the most that can still be there. A duplicate must not make the program loop.
    for (let i = 0; i <= plan.codes.length; i++) if (this.wait(WaitFor.Any, CHILD) <= 0) break
    this.handle()
    if (plan.news === News.BLOCK) this.unblock(Signal.CHLD)
    this.handle()
    this.handle()
    // This exit must not wake process 1 in place of the grandchild it inherited.
    if (plan.orphan === Orphan.ENDED) await joined(this.run)
    this.end(exited(0))
  }

  /** Only this thread lets the signal in. It holds it back as it leaves. */
  private helper(): void {
    const { note, post, plan } = this.run
    note(N.BLOCK)
    if (plan.putsOff) this.signals.putOff(() => this.handle())
    else this.signals.change(MaskChange.Block, maskOf(CAUGHT), () => this.handle())
    note(N.BLOCKED)
    this.handle()
    // The one that waits needs another then.
    if (plan.sigwait && this.hasHandled) this.send(CAUGHT)
    this.end(THREAD_OVER)
    this.host.setIdle(true)
    post(CHILD, null)
  }
  private async stopped(): Promise<void> {
    await joined(this.run)
    const released = joined(this.run)
    this.run.post(PARENT, null)
    this.run.note(N.LOOKS)
    for (;;) {
      noteCalls(this.kernel, this.slot)
      if (!isStopped(this.kernel, this.slot)) break
      untilWoken(this.kernel, this.slot)
    }
    this.run.note(N.RESUMED)
    await released
  }
  private async survivor(): Promise<void> {
    const others = joined(this.run, 2)
    if (this.run.plan.sigwait) this.run.note(N.HANDLED, this.signals.waitFor(CAUGHT))
    await others
    this.handle()
    this.unblock(CAUGHT)
    this.handle()
    this.handle()
  }
  async child(): Promise<void> {
    const { me, plan } = this.run
    const { how } = plan
    if (me === extra(plan)) {
      if (how === How.THREAD) return this.helper()
      if (plan.orphan === Orphan.LIVE) await joined(this.run)
      return this.end(exited(0))
    }
    if (me === CHILD && how === How.STOP) await this.stopped()
    if (me === CHILD && how === How.THREAD) await this.survivor()
    if (me === CHILD && how === How.LOST) this.send(Signal.KILL)
    const killed = me === CHILD && (how === How.SIGNAL || how === How.LOST)
    if (killed || (how === How.GROUP && inGroup(me))) {
      while (!this.signals.isOver()) {
        noteCalls(this.kernel, this.slot)
        if (!this.signals.isOver()) untilWoken(this.kernel, this.slot)
      }
      return this.end(signaled(processWord(this.kernel, this.slot, P.Kill)))
    }
    if (this.signals.isOver())
      return this.end(signaled(processWord(this.kernel, this.slot, P.Kill)))
    this.end(exited(plan.codes[me - CHILD]!))
  }
}
