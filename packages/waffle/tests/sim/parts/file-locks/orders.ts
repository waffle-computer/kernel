/** A program that ends before each access of its calls, while another one waits for what it has. */
import { LockKind, LockMode } from "../../../kernel/core.ts"
import { everyEndOf } from "../every-end.ts"
import { type FileLocksPlan, LAST_BYTE, type Request, VICTIM } from "./plan.ts"
import { FileLocksMoment } from "./rules.ts"
import { fileLocks } from "./suite.ts"

const request = (mode: LockMode, from: number, to: number): Request => ({
  file: 0,
  mode,
  from,
  to,
  rests: 0,
})
/** It locks everything, gives up a piece from the middle, and then may only read the first bytes. */
const CUTS = [
  request(LockMode.WRITE, 0, LAST_BYTE),
  request(LockMode.NONE, 2, 3),
  request(LockMode.READ, 0, 1),
]
const planFor = (kind: LockKind): FileLocksPlan => ({
  isChecked: false,
  kind,
  programs: [CUTS, [request(LockMode.WRITE, 0, 0)]],
  ends: true,
})

/** The program that ends goes first, so the other one always finds its locks. */
export const fileLockSearches = {
  "every-end-of-a-lock-change": everyEndOf(fileLocks, {
    plans: [planFor(LockKind.PROCESS), planFor(LockKind.FILE), planFor(LockKind.FLOCK)],
    mortal: VICTIM,
    first: VICTIM,
    reaches: [FileLocksMoment.WAITED, FileLocksMoment.FREED],
  }),
}
