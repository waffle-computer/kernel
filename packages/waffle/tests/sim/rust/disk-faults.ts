import { DiskCheck } from "../disk/checks.ts"
import { WorldProperty } from "../engine.ts"
import { fault } from "../lock/changes.ts"
import { Crate } from "./crates.ts"

/**
 * In the calls of programs. The disk Worker's part is still in TypeScript, and so are the faults in `disk/mutants.ts` that break it.
 */
export const diskFaults = [
  // An `fsync` after that has nothing to wait for, and a mount shows the old mode.
  fault(
    "new-mode-is-not-for-the-disk",
    DiskCheck.STATE,
    Crate.ATTRIBUTES,
    "    edit.set(row.mode(), new);\n    edit.set(row.changed(), Times::take(edit.quiet(), ms).latest);\n    dirty_inode(edit, inode);\n",
    "    edit.set(row.mode(), new);\n    edit.set(row.changed(), Times::take(edit.quiet(), ms).latest);\n",
  ),
  // Nothing has changed since that commit began, but it is not on the disk yet.
  fault(
    "sync-does-not-wait-for-a-commit-under-way",
    DiskCheck.STATE,
    Crate.SAVES,
    "head.is_committing().is(false)",
    "true",
  ),
  // Of a file that goes then, because it has no name any more or none in memory. TypeScript could make that call.
  fault(
    "last-close-left-to-typescript",
    WorldProperty.NO_UNHANDLED_ERROR,
    Crate.FILES,
    "            replace(outside, me.worker, me.process, fd, NOTHING, false)?;\n",
    "            return Err(Refusal::NotHere);\n",
  ),
]
