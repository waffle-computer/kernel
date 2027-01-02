import type { RustCore } from "../../core/core.ts"
import { Change, Publication } from "../publication.ts"
import type { Publish } from "./contract.ts"

/** How the file calls of a Worker or of the page tell the others that the bytes of a part are about to change. */
export const publishFor =
  (core: RustCore): Publish =>
  (caller, part, buffer, brings) =>
    new Publication(core, caller, part, buffer, brings, Change.File)
