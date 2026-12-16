import type { VfsErrorCode } from "./error-code.js"

/** The filesystem owner is gone: it was terminated or replaced, or its storage was lost. */
export class VfsOwnerLostError extends Error {
  // A literal, typed by the domain: the process graph carries no copy of `VfsErrorCode`.
  readonly code: typeof VfsErrorCode.OwnerLost = "OWNER_LOST"

  constructor(message = "Filesystem owner was terminated or replaced") {
    super(message)
  }
}
