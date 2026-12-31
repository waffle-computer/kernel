/** What a program Worker does to measure delays: `cat` on a terminal gives back each key, while a hog runs beside it. */
import { HostSignals } from "../../packages/waffle/tests/kernel/host-signals.ts"
import { DASH, ENV, run, type Runner, type Terminal } from "../combined/driver.ts"
import { Errno, P, ProcState, Signal } from "../../packages/waffle/kernel/tables/layout.ts"

const KEY = new Uint8Array([120])
const quiet = (): void => {}

export function delayOps(host: () => Runner) {
  let terminal: Terminal | undefined
  let echoed = quiet
  const spared = new Set<number>()
  const live = (): number[] => {
    const { kernel } = host().calls
    return Array.from({ length: kernel.at.processes }, (_, slot) => slot).filter((slot) => kernel.proc(slot, P.State) === ProcState.Running || kernel.proc(slot, P.State) === ProcState.Ready)
  }
  return {
    /** Start `cat` on a terminal, and wait until it has given back a first key. */
    async echoStart(): Promise<void> {
      const ready = new Promise<void>((resolve) => (echoed = resolve))
      const onReady = (made: Terminal): void => {
        terminal = made
        terminal.type(KEY)
      }
      void run(host(), { argv: ["/usr/bin/cat"], env: ENV, stdout: () => echoed(), stderr: quiet, terminal: { rows: 24, columns: 80, onReady } })
      await ready
      for (const slot of live()) spared.add(slot)
    },
    /** One key, until `cat` has printed it. */
    key(): Promise<void> {
      const back = new Promise<void>((resolve) => (echoed = resolve))
      terminal!.type(KEY)
      return back
    },
    async hogStart(script: string): Promise<void> {
      void run(host(), { argv: [DASH, "-c", script], env: ENV, cwd: "/work", stdout: quiet, stderr: quiet })
    },
    /** One of them may end by itself before the signal comes. */
    async hogStop(): Promise<void> {
      const { kernel } = host().calls
      for (const slot of live()) {
        if (spared.has(slot) || kernel.proc(slot, P.Parent) < 0) continue
        const answer = new HostSignals(kernel).trySignal(kernel.proc(slot, P.Pid), Signal.KILL)
        if (answer !== 0 && answer !== -Errno.SRCH) throw new Error(`could not signal the process: ${answer}`)
      }
    },
  }
}
