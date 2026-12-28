/**
 * What the leader and one tab that shows its terminals say to each other, on a channel that only these two have. The tab asks what
 * comes after a certain byte, again and again. So the leader keeps nothing for a tab that is slow: that one asks later.
 */
import type { Size } from "../../../own/terminals.ts"

import type { TerminalFrame } from "../../../types/tabs.ts"

export const ViewerSays = Object.freeze({
  /** It has all output before byte `at`, and wants what comes next. */
  Want: "want",
  Type: "type",
  Size: "size",
  /** The final answer arrived. Ask the leader to confirm it is still valid. */
  Received: "received",
  /** It shows this terminal no more. When it shows nothing any more, it only gives its lock back. */
  Leave: "leave",
} as const)
export const LeaderSays = Object.freeze({
  /** All terminals that the tab may show now. */
  Terminals: "terminals",
  Frames: "frames",
  /** Start the deadline in the viewing page, whose timers are active. */
  Capturing: "capturing",
  /** Ask once more even if the app has stopped pulling. */
  Drain: "drain",
  /** The view acknowledged the final answer before its grant ended. */
  Finished: "finished",
  /** The leader retired this copy before the view could acknowledge it. */
  Expired: "expired",
  /** So many bytes that were typed there need no room any more. */
  Typed: "typed",
  /** The leader shows nothing any more. */
  Over: "over",
} as const)

/** Counts what one tab was given. A terminal that it gets again, or with other rights, has another number. */
interface Copy {
  readonly copy: number
}
/** One terminal that a tab may show. */
export interface Granted extends Copy {
  readonly id: string
  readonly title: string
  readonly isWritable: boolean
}
export interface Frames extends Copy {
  readonly request: number
  readonly kind: typeof LeaderSays.Frames
  readonly frames: readonly TerminalFrame[]
  readonly final: boolean
}

export interface Want extends Copy {
  readonly request: number
  readonly kind: typeof ViewerSays.Want
  readonly at: number
  readonly generation: number
  readonly format: string | undefined
}

export type FromViewer =
  | Want
  | ({ readonly kind: typeof ViewerSays.Type; readonly bytes: Uint8Array } & Copy)
  | ({ readonly kind: typeof ViewerSays.Size } & Size & Copy)
  | ({ readonly kind: typeof ViewerSays.Received } & Copy)
  | ({ readonly kind: typeof ViewerSays.Leave } & Copy)
export type FromLeader =
  | { readonly kind: typeof LeaderSays.Terminals; readonly terminals: readonly Granted[] }
  | Frames
  | ({ readonly kind: typeof LeaderSays.Capturing; readonly request: number } & Copy)
  | ({ readonly kind: typeof LeaderSays.Typed; readonly count: number } & Copy)
  | ({ readonly kind: typeof LeaderSays.Drain } & Copy)
  | ({ readonly kind: typeof LeaderSays.Finished } & Copy)
  | ({ readonly kind: typeof LeaderSays.Expired } & Copy)
  | { readonly kind: typeof LeaderSays.Over }
