/** The page's part of the end of a system that has a process number 1, with the answers of `BootOutcome` on main. */
import { BootOutcomeKind, PowerAction } from "../../packages/waffle/core/control/boot-types.ts"
import type { ProcessExit, ProcessExitKind } from "../../packages/waffle/proc/types.ts"
import { ChildCode } from "../abi/wire.ts"
import { codeOf, valueOf } from "./kernel/child-status.ts"
import { endEverybody, forceStop, Over, programsLeft } from "./kernel/first.ts"
import type { Kernel } from "./kernel/kernel.ts"
import { G } from "./kernel/layout.ts"
import { waitOnPage } from "./page-waits.ts"

export type Outcome =
  | { readonly kind: typeof BootOutcomeKind.POWER_ACTION; readonly action: PowerAction }
  | { readonly kind: typeof BootOutcomeKind.INIT_EXITED; readonly exit: ProcessExit }
  | { readonly kind: typeof BootOutcomeKind.STOPPED }
export interface End {
  readonly outcome: Outcome
  /** Processes that were still there when the page had waited long enough. They end with their Workers. */
  readonly left: number
}
const ACTIONS: Readonly<Partial<Record<Over, PowerAction>>> = { [Over.RESTART]: PowerAction.Reboot, [Over.OFF]: PowerAction.PowerOff, [Over.HALT]: PowerAction.Halt }
/** WebKit loses some wake-ups, so the page also looks by itself. */
const LOOK_MS = 250
const PATIENCE_MS = 2_000
const LOCK_LIMIT_MS = 1_000
/** What a shell adds to the number of a signal. */
const SIGNALED = 128
const ExitKind = { EXITED: "exited", SIGNALED: "signaled" } as const satisfies Partial<typeof ProcessExitKind>

function exitOf(status: number): ProcessExit {
  const code = valueOf(status)
  if (codeOf(status) === ChildCode.EXITED) return { kind: ExitKind.EXITED, code, status: code }
  return { kind: ExitKind.SIGNALED, code, status: SIGNALED + code }
}
function outcomeOf(kernel: Kernel): Outcome {
  const { words } = kernel
  const over: Over = words[G.Over]!
  const action = ACTIONS[over]
  if (action) return { kind: BootOutcomeKind.POWER_ACTION, action }
  return over === Over.INIT ? { kind: BootOutcomeKind.INIT_EXITED, exit: exitOf(words[G.OverStatus]!) } : { kind: BootOutcomeKind.STOPPED }
}
/** Ends a system whose process number 1 does not do it. */
export async function stopByForce(kernel: Kernel): Promise<void> {
  if (!(await kernel.mutex.takeAsync(LOCK_LIMIT_MS))) throw new Error("the lock stays taken")
  // The update takes the lock as it is.
  kernel.update(() => forceStop(kernel))
}
async function change(kernel: Kernel, seen: number): Promise<void> {
  const waiting = waitOnPage(kernel.words, G.OverWake, seen, LOOK_MS)
  if (waiting.async) await Promise.race([waiting.value, new Promise((resolve) => setTimeout(resolve, LOOK_MS))])
}
/** Settled when the system is over and its processes have left, or have had `patienceMs` for it. The page then ends the Workers. */
export async function whenOver(kernel: Kernel, patienceMs = PATIENCE_MS): Promise<End> {
  const { words } = kernel
  for (let seen = Atomics.load(words, G.OverWake); Atomics.load(words, G.Over) === Over.NO; seen = Atomics.load(words, G.OverWake)) await change(kernel, seen)
  const outcome = outcomeOf(kernel)
  const limit = performance.now() + patienceMs
  for (;;) {
    const seen = Atomics.load(words, G.OverWake)
    const left = programsLeft(kernel)
    if (left === 0 || performance.now() >= limit) return { outcome, left }
    await change(kernel, seen)
    if (Atomics.load(words, G.OverWake) !== seen) continue
    // Nobody left for a while. Perhaps the Worker that ended everybody was ended itself before it was through.
    if (await kernel.mutex.takeAsync(LOCK_LIMIT_MS)) kernel.update(() => endEverybody(kernel))
  }
}
