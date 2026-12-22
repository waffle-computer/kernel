/**
 * The messages between a runtime's leader page and a view of it: a `connectRuntimeView` port in
 * the same page, or a follower page on its own `BroadcastChannel`. Both carriers use this one
 * codec. Nothing goes to a viewer before it says `ready`, and the stream stays open for the
 * view's life. See docs/guides/runtime-views.md.
 */
import type { JsonValue } from "../public/types.js"
import { PRESENCE_REVISION } from "./presence-protocol.js"
import { ViewRevokeReason } from "./view-revoke.js"

/**
 * This build's view protocol revision. A follower's `ready` travels on the presence channel, so
 * views share presence's one revision: bump `PRESENCE_REVISION` for any change to these messages.
 */
export const VIEW_REVISION = PRESENCE_REVISION
/** Bytes of input a viewer may send per terminal before the leader acknowledges them. */
export const MIRROR_INPUT_BYTES = 16 * 1024
/** `ESC c`: a full terminal reset, sent ahead of every snapshot. */
export const TERMINAL_RESET = Uint8Array.of(0x1b, 0x63)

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

/**
 * A terminal as a viewer first learns of it. `gen` counts this view's copies of terminals: a
 * terminal removed and added again under the same `id` comes back with a higher one.
 */
export interface TerminalInfo {
  readonly id: string
  readonly gen: number
  readonly title: string
  readonly writable: boolean
}

/**
 * What a viewer says about one terminal names the copy it means by `term` and `gen`, so the
 * leader can drop what was in flight for a copy it already replaced.
 */
export interface TerminalTarget {
  readonly term: string
  readonly gen: number
}

export type ViewerMessage =
  | { readonly kind: typeof ViewMessageKind.Ready; readonly rev: number; readonly viewerId: string }
  | ({ readonly kind: typeof ViewMessageKind.Input; readonly bytes: Uint8Array } & TerminalTarget)
  | ({
      readonly kind: typeof ViewMessageKind.Resize
      readonly cols: number
      readonly rows: number
    } & TerminalTarget)
  | ({ readonly kind: typeof ViewMessageKind.Credit; readonly bytes: number } & TerminalTarget)
  | { readonly kind: typeof ViewMessageKind.Detach }
  | ({ readonly kind: typeof ViewMessageKind.Detach } & TerminalTarget)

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

/**
 * The channel a follower's view talks on, one per attach, in the revision the leader and
 * follower agreed on the presence channel.
 */
export const viewChannelName = (revision: number, workspace: string, viewerId: string): string =>
  `waffle-view:${revision}:${workspace}:${viewerId}`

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
const isRevokeReason = (value: unknown): value is ViewRevokeReason =>
  Object.values<unknown>(ViewRevokeReason).includes(value)

function isTerminalInfo(value: unknown): value is TerminalInfo {
  if (typeof value !== "object" || value === null) return false
  const { id, gen, title, writable } = value as Fields
  return isText(id) && isCount(gen) && typeof title === "string" && typeof writable === "boolean"
}

const isTarget = ({ term, gen }: Fields): boolean => isText(term) && isCount(gen)

function isSurfaceList(value: unknown): value is readonly { readonly id: string }[] {
  return Array.isArray(value) && value.every((surface: unknown) => isText((surface as Fields)?.id))
}

/** What each viewer message must carry besides its kind. */
const viewerShapes: Readonly<Record<ViewerMessage["kind"], (fields: Fields) => boolean>> = {
  [ViewMessageKind.Ready]: ({ rev, viewerId }) => isCount(rev) && isText(viewerId),
  [ViewMessageKind.Input]: (fields) => isTarget(fields) && isBytes(fields.bytes),
  [ViewMessageKind.Resize]: (fields) =>
    isTarget(fields) && isDimension(fields.cols) && isDimension(fields.rows),
  [ViewMessageKind.Credit]: (fields) => isTarget(fields) && isCount(fields.bytes),
  [ViewMessageKind.Detach]: (fields) =>
    (fields.term === undefined && fields.gen === undefined) || isTarget(fields),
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
    isRevokeReason(reason) && typeof message === "string",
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

/**
 * A message a viewer sent, or `undefined` for anything this build does not understand. A detach
 * that names no terminal comes back as `{ kind }` alone, whatever `undefined` fields it carried.
 */
export function decodeViewerMessage(data: unknown): ViewerMessage | undefined {
  const message = decodeWith<ViewerMessage>(viewerShapes, data)
  if (message?.kind !== ViewMessageKind.Detach) return message
  return (message as Fields).term === undefined ? { kind: ViewMessageKind.Detach } : message
}

/** A message the leader sent, or `undefined` for anything this build does not understand. */
export const decodeLeaderMessage = (data: unknown): LeaderMessage | undefined =>
  decodeWith<LeaderMessage>(leaderShapes, data)
