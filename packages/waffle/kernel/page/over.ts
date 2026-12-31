/** The page's part of the end of a system that has a process number 1, with the answers of `BootOutcome`. */
import type { PageOwner } from "../core/page-in-rust.ts"
import { BootOutcomeKind, PowerAction } from "../../core/control/boot-types.ts"
import { Over, programsLeft } from "../tables/apps.ts"
import { G } from "../tables/layout.ts"
import { changeOrLook } from "../events/page-waits.ts"
import { exitOf } from "./own/exits.ts"
import { LOCK_LIMIT_MS } from "./own/lock-limit.ts"
import type { BootOutcome } from "./types/boot.ts"

export interface End {
  readonly outcome: BootOutcome
  /** Processes that were still there when the page had waited long enough. They end with their Workers. */
  readonly left: number
}
const ACTIONS: Readonly<Partial<Record<Over, PowerAction>>> = {
  [Over.RESTART]: PowerAction.Reboot,
  [Over.OFF]: PowerAction.PowerOff,
  [Over.HALT]: PowerAction.Halt,
}
/** WebKit loses some wake-ups, so the page also looks by itself. */
const LOOK_MS = 250
const PATIENCE_MS = 2_000
interface Waiting {
  readonly patienceMs?: number
  /** Aborted when the page stops the system in another way, because the kernel then says no more. The reason is thrown. */
  readonly signal: AbortSignal
}

function outcomeOf(kernel: PageOwner): BootOutcome {
  const { words, broken } = kernel
  // A change that was going on may have put another reason there.
  if (broken.found()) return { kind: BootOutcomeKind.STOPPED }
  const over: Over = words[G.Over]!
  const action = ACTIONS[over]
  if (action) return { kind: BootOutcomeKind.POWER_ACTION, action }
  return over === Over.INIT
    ? { kind: BootOutcomeKind.INIT_EXITED, exit: exitOf(words[G.OverStatus]!) }
    : { kind: BootOutcomeKind.STOPPED }
}
/** Ends a system whose process number 1 does not do it. */
export async function stopByForce(kernel: PageOwner): Promise<void> {
  const isStopped = await kernel.whenFree(() => (kernel.forceStop(), true), LOCK_LIMIT_MS)
  if (!isStopped) throw new Error("the lock stays taken")
}
async function change(kernel: PageOwner, seen: number): Promise<void> {
  await changeOrLook(kernel.words, G.OverWake, seen, LOOK_MS)
}
/** Settled when the system is over and its processes have left, or have had `patienceMs` for it. The page then ends the Workers. */
export async function whenOver(
  kernel: PageOwner,
  { patienceMs = PATIENCE_MS, signal }: Waiting,
): Promise<End> {
  await isOver(kernel, signal)
  return { outcome: outcomeOf(kernel), left: await whenLeft(kernel, patienceMs) }
}
async function isOver(kernel: PageOwner, signal: AbortSignal): Promise<void> {
  const { words, broken } = kernel
  const wake = (): void => void Atomics.notify(words, G.OverWake)
  signal.addEventListener("abort", wake)
  try {
    for (
      let seen = Atomics.load(words, G.OverWake);
      Atomics.load(words, G.Over) === Over.NO && !broken.found();
      seen = Atomics.load(words, G.OverWake)
    ) {
      signal.throwIfAborted()
      await change(kernel, seen)
    }
  } finally {
    signal.removeEventListener("abort", wake)
  }
}
/** Answers how many processes are still there. With broken tables the page has ended all Workers, and nobody can count. */
async function whenLeft(kernel: PageOwner, patienceMs: number): Promise<number> {
  const { words, broken } = kernel
  const limit = performance.now() + patienceMs
  for (;;) {
    if (broken.found()) return 0
    const seen = Atomics.load(words, G.OverWake)
    const left = programsLeft(kernel)
    if (left === 0 || performance.now() >= limit) return left
    await change(kernel, seen)
    if (Atomics.load(words, G.OverWake) !== seen) continue
    // Nobody left for a while. Perhaps the Worker that ended everybody was ended itself before it was through.
    await kernel.whenFree(() => kernel.endEverybody(), LOCK_LIMIT_MS)
  }
}
