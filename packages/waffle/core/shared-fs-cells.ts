import { objectFreeze } from "../proc/intrinsics/core.js"
/** Words of the shared cells every `VfsIdentity` carries: one revocation cell per identity and the
 * section count. Core and vfs code share one definition. */

/** The single word of each identity's revocation cell; 0 means the identity is live. */
export const RevocationState = objectFreeze({
  LIVE: 0,
  REVOKED: 1,
  /** Revoked and proven dead: a stopped worker can leave a section unfinished. */
  REAPED: 2,
} as const)

export const REVOCATION_WORD = 0
export const SECTION_COUNT_WORD = 0
