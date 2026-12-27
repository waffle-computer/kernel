/**
 * All calls that are tried on both versions of the core. A new case is a line in one of these files, or in a new one:
 *
 *   "rename a file": { call: (p) => p.call("path_rename", CWD, "/open/a", CWD, "/open/c") },
 *
 * `p.call` takes the name of any import of `lane/shapes.ts` and its arguments, see `Given`. Nobody says what is right, because
 * the first version tells. Every case runs as it is, with a shared memory, with a disk, and with a stop at each step.
 */
import { BURIAL_CASES } from "./burial-cases.ts"
import type { Case, Cases } from "./case.ts"
import { ATTRIBUTE_CASES } from "./attribute-cases.ts"
import { DESCRIPTOR_CASES } from "./descriptor-cases.ts"
import { ELSEWHERE_CASES } from "./elsewhere-cases.ts"
import { FILE_CASES } from "./file-cases.ts"
import { FOLDER_CASES } from "./folder-cases.ts"
import { JOB_CASES } from "./job-cases.ts"
import { NAME_CASES } from "./name-cases.ts"
import { OPENED_NAME_CASES } from "./opened-name-cases.ts"
import { PROCESS_CASES } from "./process-cases.ts"
import { ROOM_CASES } from "./room-cases.ts"
import { SEARCH_CASES } from "./search-cases.ts"
import { SIGNAL_CASES } from "./signal-cases.ts"
import { START_CASES } from "./start-cases.ts"
import { SYSTEM_CASES } from "./system-cases.ts"
import { TERMINAL_CASES } from "./terminal-cases.ts"
import { VOLUME_CASES } from "./volume-cases.ts"

/** By the name of the file that has their answers, see `answers.ts`. */
export const GROUPS: Readonly<Record<string, Cases>> = {
  attribute: ATTRIBUTE_CASES,
  burial: BURIAL_CASES,
  descriptor: DESCRIPTOR_CASES,
  elsewhere: ELSEWHERE_CASES,
  file: FILE_CASES,
  folder: FOLDER_CASES,
  job: JOB_CASES,
  name: NAME_CASES,
  "opened-name": OPENED_NAME_CASES,
  process: PROCESS_CASES,
  room: ROOM_CASES,
  search: SEARCH_CASES,
  signal: SIGNAL_CASES,
  start: START_CASES,
  system: SYSTEM_CASES,
  terminal: TERMINAL_CASES,
  volume: VOLUME_CASES,
}
export const CASES: ReadonlyMap<string, Case> = new Map(
  Object.values(GROUPS).flatMap((cases) => Object.entries(cases)),
)
