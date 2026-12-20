import { RIGHT_FD_WRITE } from "../../core/rights.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { RequestSnapshot } from "./dispatcher-state.js"

/** The private mode is only for a checked, unpositioned stderr transfer. */
export function requireDiagnosticWrite(req: RequestSnapshot, file: boolean) {
  const right = req.grantRequirements[0]
  if (
    !file ||
    req.arg0 !== 2n ||
    req.arg1 !== 0n ||
    req.arg2 <= 0n ||
    req.grantRequirements.length !== 1 ||
    right?.fd !== 2 ||
    right.right !== RIGHT_FD_WRITE ||
    right.inheriting ||
    right.anyOf
  )
    throw new VfsErrnoError(Errno.EINVAL, "invalid diagnostic write")
}
