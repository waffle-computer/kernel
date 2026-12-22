/**
 * The messages pages exchange about who leads a workspace. Every page on the origin hears them on
 * one channel per workspace, whatever its build. Each message carries the protocol revision, so a
 * page can tell that a leader exists even when it cannot follow that leader's protocol.
 */

/** This build's presence protocol revision. It also covers the view messages a leader serves. */
export const PRESENCE_REVISION = 4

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
  /** The leader has read that its storage is still its own, in the check that followed a `here`. */
  Intact: "intact",
  /**
   * A leader's storage is gone, so the site's data was cleared under it. Every page that was open
   * when a check began that found the storage intact is from before that clear.
   */
  Lost: "lost",
} as const)
export type PresenceMessageKind = (typeof PresenceMessageKind)[keyof typeof PresenceMessageKind]

/** How far the leader's runtime has come. */
export const LeaderPhase = Object.freeze({
  /** It holds the workspace's storage and is still starting. */
  Starting: "starting",
  /** Its runtime is ready. */
  Ready: "ready",
  /**
   * Its runtime ended, and the page cannot prove yet that every Worker that held the workspace's
   * files has stopped.
   */
  Ending: "ending",
} as const)
export type LeaderPhase = (typeof LeaderPhase)[keyof typeof LeaderPhase]

interface ProbeMessage {
  readonly kind: typeof PresenceMessageKind.Probe
  readonly rev: number
  /** Set by a page that has to tell an answer to this probe from any other `here`. */
  readonly probeId?: string | undefined
}

export interface HereMessage {
  readonly kind: typeof PresenceMessageKind.Here
  readonly rev: number
  readonly leaderId: string
  /** Absent when the leader runs another revision, whose phases this build does not know. */
  readonly phase?: LeaderPhase
  /** The `probeId` of the probe this answers, if it had one. */
  readonly answers?: string | undefined
  /**
   * The storage check the leader begins once it has said this. Each has a higher number than the one
   * before. Absent when none follows: the page is ending, or runs another revision.
   */
  readonly check?: number | undefined
}

interface ReadyMessage {
  readonly kind: typeof PresenceMessageKind.Ready
  readonly rev: number
  readonly leaderId: string
  readonly viewerId: string
}

export interface IntactMessage {
  readonly kind: typeof PresenceMessageKind.Intact
  readonly rev: number
  readonly leaderId: string
  /** The check that found it, as the `here` before that check named it. */
  readonly check: number
}

interface LostMessage {
  readonly kind: typeof PresenceMessageKind.Lost
  readonly rev: number
  readonly leaderId: string
}

export type PresenceMessage =
  | ProbeMessage
  | HereMessage
  | ReadyMessage
  | IntactMessage
  | LostMessage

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
 * `here` from another revision keeps only what every revision shares: who leads. Anything else
 * from another revision but a `probe` is dropped.
 */
export function decodePresenceMessage(
  data: unknown,
  revision: number,
): PresenceMessage | undefined {
  if (typeof data !== "object" || data === null) return undefined
  const { kind, rev, leaderId, phase, viewerId, probeId, answers, check } = data as Record<
    string,
    unknown
  >
  if (typeof rev !== "number" || !Number.isInteger(rev)) return undefined
  if (kind === PresenceMessageKind.Probe) return { kind, rev, probeId: optionalId(probeId) }
  if (typeof leaderId !== "string" || leaderId === "") return undefined
  if (rev !== revision)
    return kind === PresenceMessageKind.Here ? { kind, rev, leaderId } : undefined
  switch (kind) {
    case PresenceMessageKind.Here:
      if (!phases.has(phase)) return undefined
      return {
        kind,
        rev,
        leaderId,
        phase: phase as LeaderPhase,
        answers: optionalId(answers),
        check: isCheck(check) ? check : undefined,
      }
    case PresenceMessageKind.Ready:
      if (typeof viewerId !== "string" || viewerId === "") return undefined
      return { kind, rev, leaderId, viewerId }
    case PresenceMessageKind.Intact:
      return isCheck(check) ? { kind, rev, leaderId, check } : undefined
    case PresenceMessageKind.Lost:
      return { kind, rev, leaderId }
    default:
      return undefined
  }
}

const optionalId = (id: unknown): string | undefined => (typeof id === "string" ? id : undefined)

const isCheck = (check: unknown): check is number => Number.isInteger(check)
