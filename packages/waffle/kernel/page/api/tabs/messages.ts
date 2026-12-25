/**
 * What the tabs of a site say to each other about one workspace. Nothing here decides who leads: that is whoever has the volume's
 * lock. It only tells the others who that is, and what to show meanwhile.
 */
import type { JsonValue } from "../../types/tabs.ts"

/** Tabs with another number understand only who leads. The tabs of the kernel before this one had 1 to 3. */
export const REVISION = 4

export const Say = Object.freeze({
  /** Asks who leads. */
  Probe: "probe",
  /** The leader's answer. It also says so by itself when there is something new. */
  Here: "here",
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
  /** Missing when the leader has another revision. */
  readonly phase?: Phase
  readonly published?: Published | undefined
}
export type Message = Probe | Here

export const channelName = (volume: string): string => `waffle-presence:${volume}`

const PHASES: ReadonlySet<unknown> = new Set(Object.values(Phase))
type Fields = Readonly<Record<string, unknown>>
const fieldsOf = (data: unknown): Fields | undefined =>
  typeof data === "object" && data !== null ? (data as Fields) : undefined

/** Another tab may have any version of this code. What this one doesn't understand is nothing. */
export function readMessage(data: unknown, revision: number): Message | undefined {
  const { kind, rev, leaderId, phase, published } = fieldsOf(data) ?? {}
  if (typeof rev !== "number") return undefined
  if (kind === Say.Probe) return { kind, rev }
  if (kind !== Say.Here || typeof leaderId !== "string" || leaderId === "") return undefined
  if (rev !== revision) return { kind, rev, leaderId }
  if (!PHASES.has(phase)) return undefined
  return { kind, rev, leaderId, phase: phase as Phase, published: readPublished(published) }
}
function readPublished(data: unknown): Published | undefined {
  const { count, state } = fieldsOf(data) ?? {}
  return typeof count === "number" ? { count, state: state as JsonValue } : undefined
}
