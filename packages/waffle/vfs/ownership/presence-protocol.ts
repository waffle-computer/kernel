/**
 * The messages pages exchange about who leads a workspace. Every page on the origin hears them on
 * one channel per workspace, whatever its build. Each message carries the protocol revision, so a
 * page can tell that a leader exists even when it cannot follow that leader's protocol.
 */

/** This build's presence protocol revision. It also covers the view messages a leader serves. */
export const PRESENCE_REVISION = 1

export const PresenceMessageKind = Object.freeze({
  /** Asks whether a page leads the workspace. */
  Probe: "probe",
  /** The leader's announcement: sent on taking storage, at ready, and in answer to a probe. */
  Here: "here",
  /**
   * A follower's view handshake: its view listens on its own channel and it holds its viewer
   * liveness lock, so the leader it names may serve it.
   */
  Ready: "ready",
} as const)
export type PresenceMessageKind = (typeof PresenceMessageKind)[keyof typeof PresenceMessageKind]

/** How far the leader's runtime has come. */
export const LeaderPhase = Object.freeze({
  /** It holds the workspace's storage and is still starting. */
  Starting: "starting",
  /** Its runtime is ready. */
  Ready: "ready",
} as const)
export type LeaderPhase = (typeof LeaderPhase)[keyof typeof LeaderPhase]

interface ProbeMessage {
  readonly kind: typeof PresenceMessageKind.Probe
  readonly rev: number
}

export interface HereMessage {
  readonly kind: typeof PresenceMessageKind.Here
  readonly rev: number
  readonly leaderId: string
  /** Absent when the leader runs another revision, whose phases this build does not know. */
  readonly phase?: LeaderPhase
}

interface ReadyMessage {
  readonly kind: typeof PresenceMessageKind.Ready
  readonly rev: number
  readonly leaderId: string
  readonly viewerId: string
}

export type PresenceMessage = ProbeMessage | HereMessage | ReadyMessage

/** The channel every page of the origin uses for `workspace`. */
export const presenceChannelName = (workspace: string): string => `waffle-presence:${workspace}`

/**
 * The leader liveness lock: the leader page holds it exclusively while its runtime holds the
 * workspace's storage, and followers wait for it in shared mode.
 */
export const leaderLockName = (workspace: string): string => `waffle-leader-${workspace}`

const phases: ReadonlySet<unknown> = new Set(Object.values(LeaderPhase))

/**
 * A message another page sent, or `undefined` for anything this build does not understand. A
 * `here` from another revision keeps only what every revision shares: who leads. A `ready` from
 * another revision is dropped.
 */
export function decodePresenceMessage(
  data: unknown,
  revision: number,
): PresenceMessage | undefined {
  if (typeof data !== "object" || data === null) return undefined
  const { kind, rev, leaderId, phase, viewerId } = data as Record<string, unknown>
  if (typeof rev !== "number" || !Number.isInteger(rev)) return undefined
  if (kind === PresenceMessageKind.Probe) return { kind, rev }
  if (typeof leaderId !== "string" || leaderId === "") return undefined
  if (kind === PresenceMessageKind.Ready) {
    // Views are served only within one revision.
    if (rev !== revision || typeof viewerId !== "string" || viewerId === "") return undefined
    return { kind, rev, leaderId, viewerId }
  }
  if (kind !== PresenceMessageKind.Here) return undefined
  if (rev !== revision) return { kind, rev, leaderId }
  if (!phases.has(phase)) return undefined
  return { kind, rev, leaderId, phase: phase as LeaderPhase }
}
