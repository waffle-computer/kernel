/** A system with a process number 1. */
import type { GraphicsSession } from "../../../browser/display/owner.ts"
import type { NetworkEgress } from "../../../browser/net/outbound.ts"
import type { BootOutcomeKind, PowerAction } from "../../../core/control/boot-types.ts"
import type { ProcessExit } from "../../../proc/types.ts"
import type { BootedTerminal, OpenTerminalOptions } from "./terminals.ts"

/** How a system with a process number 1 ended. */
export type BootOutcome =
  | { readonly kind: typeof BootOutcomeKind.POWER_ACTION; readonly action: PowerAction }
  | { readonly kind: typeof BootOutcomeKind.INIT_EXITED; readonly exit: ProcessExit }
  | { readonly kind: typeof BootOutcomeKind.STOPPED }

export interface BootOptions {
  readonly args?: readonly string[]
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
  readonly console?: OpenTerminalOptions
  readonly graphics?: GraphicsSession
  /** Every program in the system shares this access. Check each destination in `connect`. */
  readonly networkEgress?: NetworkEgress
}

export interface BootedSystem {
  /** Primary console PTY (backing `/dev/console` and `/dev/pts/0`). */
  readonly console: BootedTerminal
  /** Initial image generation of PID 1 (for authenticating the host lifecycle socket). */
  readonly initImageGeneration: number
  /** Open one more terminal for the system (`/dev/pts/N`). */
  openTerminal(options?: OpenTerminalOptions): BootedTerminal
  /**
   * Resolves once PID 1 and all descendants have terminated and retired. The terminals' `output`
   * streams then hold everything the programs wrote, and their end.
   */
  readonly result: Promise<BootOutcome>
  /** Forced firmware stop (host SIGKILL with `force: true`, bypassing PID 1 immunity). */
  forceStop(): Promise<BootOutcome>
}
