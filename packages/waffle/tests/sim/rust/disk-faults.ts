import { DiskCheck } from "../disk/checks.ts"
import type { DiskDefect } from "../disk/mutants.ts"
import { RustCheck } from "./call-watch.ts"
import { Crate } from "./crates.ts"

/**
 * In the calls of programs. The disk Worker's part is still in TypeScript, and so are the faults in `disk/mutants.ts` that break it.
 */
export const diskFaults: readonly DiskDefect[] = [
  {
    // An `fsync` after that has nothing to wait for, and a mount shows the old mode.
    name: "new-mode-is-not-for-the-disk",
    caughtBy: DiskCheck.STATE,
    foundIn: "root-forgotten-by-failed-flush",
    file: Crate.ATTRIBUTES,
    find: "    edit.set(row.mode(), new);\n    edit.set(row.changed(), Times::take(edit.quiet(), ms).latest);\n    dirty_inode(edit, inode);\n",
    replace:
      "    edit.set(row.mode(), new);\n    edit.set(row.changed(), Times::take(edit.quiet(), ms).latest);\n",
  },
  {
    // Nothing has changed since that commit began, but it is not on the disk yet.
    name: "sync-does-not-wait-for-a-commit-under-way",
    caughtBy: DiskCheck.STATE,
    foundIn: "sync-comes-after-room-was-made",
    file: Crate.SAVES,
    find: "head.is_committing().is(false)",
    replace: "true",
  },
  {
    // Of a file that goes then, because it has no name any more or none in memory. TypeScript could make that call.
    name: "last-close-left-to-typescript",
    caughtBy: RustCheck.MAKES,
    foundIn: "file-without-a-name-is-closed",
    file: Crate.FILES,
    find: "            replace(outside, me.worker, me.process, fd, NOTHING, false)?;\n",
    replace: "            return Err(Refusal::NotHere);\n",
  },
  {
    // A program makes that call inside a write of the disk Worker, which takes the error for a refused write and goes on.
    name: "mode-left-to-typescript-during-a-commit",
    caughtBy: RustCheck.MAKES,
    foundIn: "tree-takes-a-block-held-back-before",
    file: Crate.ATTRIBUTES,
    find: "    let old = row.mode().get();\n",
    replace:
      "    let old = if ground::tables::store::head().is_committing().load() { return Err(Refusal::NotHere) } else { row.mode().get() };\n",
  },
  {
    name: "question-does-not-wake-the-disk",
    caughtBy: RustCheck.WAKES,
    foundIn: "page-changes-while-it-comes",
    file: Crate.NEEDS,
    find: "    head().disk_wake().without_lock().wake();\n",
    replace: "",
  },
  {
    name: "save-does-not-wake-the-disk",
    caughtBy: RustCheck.WAKES,
    foundIn: "first-record-alone",
    file: Crate.SAVES,
    find: "    head.disk_wake().without_lock().wake();\n",
    replace: "",
  },
  {
    // The disk Worker is awake, but finds nothing to do.
    name: "save-that-nobody-asks-for",
    caughtBy: RustCheck.WAKES,
    foundIn: "first-record-alone",
    file: Crate.SAVES,
    find: "    let ticket = head.sync_want().without_lock().add_one();\n",
    replace: "    let ticket = head.sync_want().load().wrapping_add(1);\n",
  },
  {
    name: "change-does-not-wake-the-disk",
    caughtBy: RustCheck.WAKES,
    foundIn: "first-record-alone",
    file: Crate.EDIT,
    find: "    if is_asleep {\n        wake_disk(state);\n    }\n",
    replace: "",
  },
  {
    name: "old-bytes-come-back-behind-a-cut",
    caughtBy: DiskCheck.CONTENTS,
    foundIn: "old-bytes-behind-a-cut",
    file: Crate.WRITES,
    find: "    page.bytes().part(offset, count).clear();\n",
    replace: "",
  },
  {
    name: "emptied-file-keeps-its-times",
    caughtBy: DiskCheck.GIVES,
    foundIn: "empty-file-is-emptied",
    file: Crate.FILES,
    find: "wanted.has(flag::TRUNC) && inode.row().mode().get().is(FileType::File)",
    replace:
      "wanted.has(flag::TRUNC) && inode.row().mode().get().is(FileType::File) && !inode.row().size().is(0.0)",
  },
]
