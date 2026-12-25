/**
 * What the tabs of a site say to each other about one workspace. Nothing here decides who leads: that is whoever has the volume's
 * lock. It only tells the others who that is, and what to show meanwhile.
 */
import type { JsonValue } from "../../types/tabs.ts"

/** Tabs with another number understand only who leads. The tabs of the kernel before this one had 1 to 3. */
export const REVISION = 5

export const Say = Object.freeze({
  /** Asks who leads. */
  Probe: "probe",
  /** The leader's answer. It also says so by itself when there is something new. */
  Here: "here",
  /** Asks the leader for its terminals, on the channel of the view that has this name. */
  Show: "show",
} as const)
export const Phase = Object.freeze({
  /** It has the volume, and its runtime is starting. */
  Starting: "starting",
  Ready: "ready",
} as const)
export type Phase = (typeof Phase)[keyof typeof Phase]

/** What a leader's app has published last. The number tells it from the one before. */
export interface Published {
  readonly count: number
  readonly state: JsonValue
}
export interface Probe {
  readonly kind: typeof Say.Probe
  readonly rev: number
}
export interface Here {
  readonly kind: typeof Say.Here
  readonly rev: number
  readonly leaderId: string
  /** The browser knows by it whether the leader still has the volume. Missing when the leader is too old to say it. */
  readonly life?: string
  /** Missing when the leader has another revision. */
  readonly phase?: Phase
  readonly published?: Published | undefined
  /** It has terminals for others. */
  readonly isServing?: boolean
}
export interface Show {
  readonly kind: typeof Say.Show
  readonly rev: number
  readonly leaderId: string
  readonly viewer: string
}
export type Message = Probe | Here | Show

export const channelName = (volume: string): string => `waffle-presence:${volume}`
/** The channel of one view, and the lock that its tab has meanwhile. */
export const viewName = (volume: string, viewer: string): string =>
  `waffle-view:${volume}:${viewer}`

const PHASES: ReadonlySet<unknown> = new Set(Object.values(Phase))
type Fields = Readonly<Record<string, unknown>>
const fieldsOf = (data: unknown): Fields | undefined =>
  typeof data === "object" && data !== null ? (data as Fields) : undefined

const isName = (value: unknown): value is string => typeof value === "string" && value !== ""

/** Another tab may have any version of this code. What this one doesn't understand is nothing. */
export function readMessage(data: unknown, revision: number): Message | undefined {
  const fields = fieldsOf(data) ?? {}
  const { kind, rev, leaderId, life } = fields
  if (typeof rev !== "number") return undefined
  if (kind === Say.Probe) return { kind, rev }
  if (!isName(leaderId)) return undefined
  if (kind === Say.Here) {
    const here = { kind, rev, leaderId, ...(isName(life) && { life }) }
    return readHere(fields, here, rev === revision)
  }
  const { viewer } = fields
  if (kind !== Say.Show || rev !== revision || !isName(viewer)) return undefined
  return { kind, rev, leaderId, viewer }
}
/** Of another version, only who leads is understood. */
function readHere(
  { phase, published, isServing }: Fields,
  here: Here,
  isSame: boolean,
): Here | undefined {
  if (!isSame) return here
  if (!PHASES.has(phase)) return undefined
  return {
    ...here,
    phase: phase as Phase,
    published: readPublished(published),
    isServing: isServing === true,
  }
}
function readPublished(data: unknown): Published | undefined {
  const { count, state } = fieldsOf(data) ?? {}
  return typeof count === "number" ? { count, state: state as JsonValue } : undefined
}
