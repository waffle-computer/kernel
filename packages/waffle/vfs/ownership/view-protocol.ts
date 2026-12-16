/**
 * The messages between a runtime's leader page and a view of it: a `connectRuntimeView` port in
 * the same page, or a follower page on its own `BroadcastChannel`. Both carriers use this one
 * codec. Nothing goes to a viewer before it says `ready`, and the stream stays open for the
 * view's life. See docs/guides/runtime-views.md.
 */
import type { JsonValue } from "../public/types.js"

/** This build's view protocol revision. Followers attach only to a leader of their revision. */
export const VIEW_REVISION = 1
/** Bytes of output a viewer may hold unread per terminal, and the default scrollback. */
export const MIRROR_WINDOW_BYTES = 64 * 1024
/** Bytes of input a viewer may send per terminal before the leader acknowledges them. */
export const MIRROR_INPUT_BYTES = 16 * 1024
/** `ESC c`: a full terminal reset, sent ahead of every snapshot. */
export const TERMINAL_RESET = Uint8Array.of(0x1b, 0x63)
/** Where a snapshot starts, once the scrollback has dropped bytes: just after a line feed. */
export const LINE_FEED = 0x0a

export const ViewMessageKind = Object.freeze({
  // viewer → leader
  /** The viewer listens: the leader may send. Carries the protocol revision. */
  Ready: "ready",
  /** Bytes typed into a writable terminal. */
  Input: "input",
  /** The viewer's terminal size. Applied once that viewer has typed. */
  Resize: "resize",
  /** Output bytes the viewer has read, returned to its window. */
  Credit: "credit",
  /** The viewer stops viewing one terminal, or the whole view. */
  Detach: "detach",
  // leader → viewer
  /** The first message: terminals, surfaces, the leader's state, and a filesystem port. */
  Init: "init",
  TerminalAdded: "terminal-added",
  TerminalRemoved: "terminal-removed",
  /** A snapshot that replaces the viewer's screen: at attach, and once after a stall. */
  Reset: "reset",
  Output: "output",
  /** Input the terminal accepted, which frees that much of the viewer's input window. */
  InputAck: "input-ack",
  /** The leader's published state. */
  State: "state",
  /** The view ends; the leader sends nothing more. */
  Revoked: "revoked",
} as const)
export type ViewMessageKind = (typeof ViewMessageKind)[keyof typeof ViewMessageKind]

/** Why a view ended. */
export const ViewRevokeReason = Object.freeze({
  /** The leader's runtime let go of storage while its page is hidden. */
  Parked: "parked",
  /** The leader's runtime lost its workspaces to another owner, or their storage is gone. */
  Superseded: "superseded",
  /** The leader's runtime or its presence ended. */
  Shutdown: "shutdown",
  /** The viewer went away: its page closed, or it detached. */
  Gone: "gone",
  /** The viewer broke the protocol, as by sending more than its window. */
  Protocol: "protocol",
  /** The leader refused the grants. */
  Refused: "refused",
} as const)
export type ViewRevokeReason = (typeof ViewRevokeReason)[keyof typeof ViewRevokeReason]

/** A terminal as a viewer first learns of it. */
export interface TerminalInfo {
  readonly id: string
  readonly title: string
  readonly writable: boolean
}

export type ViewerMessage =
  | { readonly kind: typeof ViewMessageKind.Ready; readonly rev: number; readonly viewerId: string }
  | {
      readonly kind: typeof ViewMessageKind.Input
      readonly term: string
      readonly bytes: Uint8Array
    }
  | {
      readonly kind: typeof ViewMessageKind.Resize
      readonly term: string
      readonly cols: number
      readonly rows: number
    }
  | { readonly kind: typeof ViewMessageKind.Credit; readonly term: string; readonly bytes: number }
  | { readonly kind: typeof ViewMessageKind.Detach; readonly term?: string }

export type LeaderMessage =
  | {
      readonly kind: typeof ViewMessageKind.Init
      readonly terminals: readonly TerminalInfo[]
      readonly surfaces: readonly { readonly id: string }[]
      readonly state?: JsonValue
      readonly fsPort?: MessagePort
    }
  | { readonly kind: typeof ViewMessageKind.TerminalAdded; readonly terminal: TerminalInfo }
  | { readonly kind: typeof ViewMessageKind.TerminalRemoved; readonly term: string }
  | {
      readonly kind: typeof ViewMessageKind.Reset
      readonly term: string
      readonly snapshot: Uint8Array
    }
  | {
      readonly kind: typeof ViewMessageKind.Output
      readonly term: string
      readonly bytes: Uint8Array
    }
  | {
      readonly kind: typeof ViewMessageKind.InputAck
      readonly term: string
      readonly bytes: number
    }
  | { readonly kind: typeof ViewMessageKind.State; readonly state: JsonValue }
  | {
      readonly kind: typeof ViewMessageKind.Revoked
      readonly reason: ViewRevokeReason
      readonly message: string
    }

/** One end of a view's stream: a `MessagePort`, or a follower's `BroadcastChannel`. */
export interface ViewLink<Out> {
  post(message: Out, transfer?: Transferable[]): void
  close(): void
}

/** The channel a follower's view talks on, one per attach. */
export const viewChannelName = (workspace: string, viewerId: string): string =>
  `waffle-view:${VIEW_REVISION}:${workspace}:${viewerId}`

/**
 * The viewer liveness lock: a follower holds it while its view is attached, and the leader waits
 * for it, so a grant means the follower's page is gone.
 */
export const viewerLockName = (workspace: string, viewerId: string): string =>
  `waffle-viewer-${workspace}-${viewerId}`

type Fields = Readonly<Record<string, unknown>>

const isText = (value: unknown): value is string => typeof value === "string" && value !== ""
const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
const isDimension = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 0xffff
const isBytes = (value: unknown): value is Uint8Array => value instanceof Uint8Array
const revokeReasons: ReadonlySet<unknown> = new Set(Object.values(ViewRevokeReason))

function isTerminalInfo(value: unknown): value is TerminalInfo {
  if (typeof value !== "object" || value === null) return false
  const { id, title, writable } = value as Fields
  return isText(id) && typeof title === "string" && typeof writable === "boolean"
}

function isSurfaceList(value: unknown): value is readonly { readonly id: string }[] {
  return Array.isArray(value) && value.every((surface: unknown) => isText((surface as Fields)?.id))
}

/** What each viewer message must carry besides its kind. */
const viewerShapes: Readonly<Record<ViewerMessage["kind"], (fields: Fields) => boolean>> = {
  [ViewMessageKind.Ready]: ({ rev, viewerId }) => isCount(rev) && isText(viewerId),
  [ViewMessageKind.Input]: ({ term, bytes }) => isText(term) && isBytes(bytes),
  [ViewMessageKind.Resize]: ({ term, cols, rows }) =>
    isText(term) && isDimension(cols) && isDimension(rows),
  [ViewMessageKind.Credit]: ({ term, bytes }) => isText(term) && isCount(bytes),
  [ViewMessageKind.Detach]: ({ term }) => term === undefined || isText(term),
}

/** What each leader message must carry besides its kind. */
const leaderShapes: Readonly<Record<LeaderMessage["kind"], (fields: Fields) => boolean>> = {
  [ViewMessageKind.Init]: ({ terminals, surfaces }) =>
    Array.isArray(terminals) && terminals.every(isTerminalInfo) && isSurfaceList(surfaces),
  [ViewMessageKind.TerminalAdded]: ({ terminal }) => isTerminalInfo(terminal),
  [ViewMessageKind.TerminalRemoved]: ({ term }) => isText(term),
  [ViewMessageKind.Reset]: ({ term, snapshot }) => isText(term) && isBytes(snapshot),
  [ViewMessageKind.Output]: ({ term, bytes }) => isText(term) && isBytes(bytes),
  [ViewMessageKind.InputAck]: ({ term, bytes }) => isText(term) && isCount(bytes),
  [ViewMessageKind.State]: ({ state }) => state !== undefined,
  [ViewMessageKind.Revoked]: ({ reason, message }) =>
    revokeReasons.has(reason) && typeof message === "string",
}

function decodeWith<Message>(
  shapes: Readonly<Record<string, (fields: Fields) => boolean>>,
  data: unknown,
): Message | undefined {
  if (typeof data !== "object" || data === null) return undefined
  const fields = data as Fields
  const { kind } = fields
  if (typeof kind !== "string" || !Object.hasOwn(shapes, kind)) return undefined
  return shapes[kind]!(fields) ? (data as Message) : undefined
}

/** A message a viewer sent, or `undefined` for anything this build does not understand. */
export const decodeViewerMessage = (data: unknown): ViewerMessage | undefined =>
  decodeWith<ViewerMessage>(viewerShapes, data)

/** A message the leader sent, or `undefined` for anything this build does not understand. */
export const decodeLeaderMessage = (data: unknown): LeaderMessage | undefined =>
  decodeWith<LeaderMessage>(leaderShapes, data)
