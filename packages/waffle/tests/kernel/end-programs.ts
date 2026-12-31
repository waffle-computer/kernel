/** Ends what a test has started, whatever that does meanwhile. */
import type { Scheduler } from "../../kernel/core/host/scheduler.ts"
import { Errno, P, Signal } from "../../kernel/tables/layout.ts"
import { HostSignals } from "./host-signals.ts"
import { liveIn } from "./processes.ts"

/** One of them may end by itself before the signal comes. */
const killIn =
  (kernel: Scheduler) =>
  (pid: number): void => {
    const answer = new HostSignals(kernel).trySignal(pid, Signal.KILL)
    if (answer !== 0 && answer !== -Errno.SRCH)
      throw new Error(`could not signal the process: ${answer}`)
  }

/**
 * Kills all programs but those in the rows `spared`. The page's own rows stay, and only `P.IsPage` tells them apart: a program whose
 * parent has just ended has no parent either. Until its signal comes, a program can start others. So this looks again after each one.
 */
export function endPrograms(
  kernel: Scheduler,
  spared: ReadonlySet<number>,
  kill = killIn(kernel),
): void {
  const told = new Set<number>()
  const isLeft = (slot: number): boolean =>
    !spared.has(slot) &&
    kernel.proc(slot, P.Home) === slot &&
    kernel.proc(slot, P.IsPage) === 0 &&
    !told.has(kernel.proc(slot, P.Pid))
  for (;;) {
    const slot = liveIn(kernel).find(isLeft)
    if (slot === undefined) return
    const pid = kernel.proc(slot, P.Pid)
    told.add(pid)
    kill(pid)
  }
}
