/**
 * Why a view ended, as the leader tells a viewer. Presence names these reasons when a lease ends,
 * so they live apart from the view codec, which loads only once a view is served.
 */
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
