/**
 * The messages pages exchange about who leads a workspace. Every page on the origin hears them on
 * one channel per workspace, whatever its build. Each message carries the protocol revision, so a
 * page can tell that a leader exists even when it cannot follow that leader's protocol.
 */

/** This build's presence protocol revision. It also covers the view messages a leader serves. */
export const PRESENCE_REVISION = 2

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
  /**
   * A follower's locks do not show the liveness lock of the leader it names: one of the two pages
   * was open when the site's data was cleared. The leader checks its storage and says `storage`.
   */
  Unseen: "unseen",
  /** What became of a leader's storage: the answer to `unseen`, and said whenever it lets go. */
  Storage: "storage",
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

/** What a leader says of the workspace's storage. */
export const StorageVerdict = Object.freeze({
  /** It just checked: the storage is its own, and it holds the liveness lock. */
  Held: "held",
  /** The storage is gone and its runtime is ending, which still holds handles on the old files. */
  Lost: "lost",
  /** Its runtime let go: every handle it had is closed. */
  Released: "released",
} as const)
export type StorageVerdict = (typeof StorageVerdict)[keyof typeof StorageVerdict]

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

interface UnseenMessage {
  readonly kind: typeof PresenceMessageKind.Unseen
  readonly rev: number
  readonly leaderId: string
}

interface StorageMessage {
  readonly kind: typeof PresenceMessageKind.Storage
  readonly rev: number
  readonly leaderId: string
  readonly verdict: StorageVerdict
}

export type PresenceMessage =
  | ProbeMessage
  | HereMessage
  | ReadyMessage
  | UnseenMessage
  | StorageMessage

/** The channel every page of the origin uses for `workspace`. */
export const presenceChannelName = (workspace: string): string => `waffle-presence:${workspace}`

/**
 * The leader liveness lock: the leader page holds it exclusively while its runtime holds the
 * workspace's storage, and followers wait for it in shared mode.
 */
export const leaderLockName = (workspace: string): string => `waffle-leader-${workspace}`

const phases: ReadonlySet<unknown> = new Set(Object.values(LeaderPhase))
const verdicts: ReadonlySet<unknown> = new Set(Object.values(StorageVerdict))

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
  const { kind, rev, leaderId, phase, viewerId, verdict } = data as Record<string, unknown>
  if (typeof rev !== "number" || !Number.isInteger(rev)) return undefined
  if (kind === PresenceMessageKind.Probe) return { kind, rev }
  if (typeof leaderId !== "string" || leaderId === "") return undefined
  if (rev !== revision)
    return kind === PresenceMessageKind.Here ? { kind, rev, leaderId } : undefined
  switch (kind) {
    case PresenceMessageKind.Here:
      return phases.has(phase) ? { kind, rev, leaderId, phase: phase as LeaderPhase } : undefined
    case PresenceMessageKind.Ready:
      if (typeof viewerId !== "string" || viewerId === "") return undefined
      return { kind, rev, leaderId, viewerId }
    case PresenceMessageKind.Unseen:
      return { kind, rev, leaderId }
    case PresenceMessageKind.Storage:
      if (!verdicts.has(verdict)) return undefined
      return { kind, rev, leaderId, verdict: verdict as StorageVerdict }
    default:
      return undefined
  }
}
