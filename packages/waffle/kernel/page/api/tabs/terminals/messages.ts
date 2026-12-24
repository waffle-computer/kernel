/**
 * What the leader and one tab that shows its terminals say to each other, on a channel that only these two have. The tab asks what
 * comes after a certain byte, again and again. So the leader keeps nothing for a tab that is slow: that one asks later.
 */
import type { Size } from "../../../own/terminals.ts"

export const ViewerSays = Object.freeze({
  /** It has all output before byte `at`, and wants what comes next. */
  Want: "want",
  Type: "type",
  Size: "size",
  /** It shows this terminal no more. */
  Leave: "leave",
  /** It shows nothing any more. */
  Gone: "gone",
} as const)
export const LeaderSays = Object.freeze({
  /** All terminals that the tab may show now. */
  Terminals: "terminals",
  /** What comes from byte `from` on. When `isFresh`, the tab has missed some before that, and its screen starts anew. */
  Output: "output",
  /** So many bytes that were typed there need no room any more. */
  Typed: "typed",
  /** The terminal is over. With everything from byte `from` on, and an empty screen can begin at byte `start`. */
  Ended: "ended",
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
export interface Ended extends Copy {
  readonly kind: typeof LeaderSays.Ended
  readonly from: number
  readonly start: number
  readonly bytes: Uint8Array
}
export interface Output extends Copy {
  readonly kind: typeof LeaderSays.Output
  readonly from: number
  readonly bytes: Uint8Array
  readonly isFresh: boolean
}
export type FromViewer =
  | ({ readonly kind: typeof ViewerSays.Want; readonly at: number } & Copy)
  | ({ readonly kind: typeof ViewerSays.Type; readonly bytes: Uint8Array } & Copy)
  | ({ readonly kind: typeof ViewerSays.Size } & Size & Copy)
  | ({ readonly kind: typeof ViewerSays.Leave } & Copy)
  | { readonly kind: typeof ViewerSays.Gone }
export type FromLeader =
  | { readonly kind: typeof LeaderSays.Terminals; readonly terminals: readonly Granted[] }
  | Output
  | ({ readonly kind: typeof LeaderSays.Typed; readonly count: number } & Copy)
  | Ended
  | { readonly kind: typeof LeaderSays.Over }
