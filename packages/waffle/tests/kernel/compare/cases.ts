/**
 * All calls that are tried on both versions of the core. A new case is a line in one of these files, or in a new one:
 *
 *   "rename a file": { call: (p) => p.call("path_rename", CWD, "/open/a", CWD, "/open/c") },
 *
 * `p.call` takes the name of any import of `lane/shapes.ts` and its arguments, see `Given`. Nobody says what is right, because
 * the first version tells. Every case runs as it is, with a shared memory, with a disk, and with a stop at each step.
 */
import type { Case } from "./case.ts"
import { FILE_CASES } from "./file-cases.ts"
import { OPENED_NAME_CASES } from "./opened-name-cases.ts"
import { PROCESS_CASES } from "./process-cases.ts"

export const CASES: ReadonlyMap<string, Case> = new Map(
  Object.entries(FILE_CASES).concat(
    Object.entries(OPENED_NAME_CASES),
    Object.entries(PROCESS_CASES),
  ),
)
