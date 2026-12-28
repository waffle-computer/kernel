import { join } from "node:path"
import { DiskCheck } from "../disk/checks.ts"
import type { DiskDefect } from "../disk/mutants.ts"
import { kernelFile } from "../disk/sources.ts"
import { RustCheck } from "./call-watch.ts"
import { Crate } from "./crates.ts"

/**
 * In the calls of programs. The disk Worker's part is still in TypeScript, and so are the faults in `disk/mutants.ts` that break it.
 */
export const diskFaults: readonly DiskDefect[] = [
  // Of files whose contents are elsewhere. Each of these is in TypeScript too, by the same name.
  {
    // The next write tries to bring the old contents first, and they do not fit the empty file.
    name: "emptied-file-keeps-its-hash",
    caughtBy: DiskCheck.REPLIES,
    foundIn: "file-with-other-contents-is-emptied",
    file: Crate.WRITES,
    find: "    if source_of(inode).is_some() {\n        forget_source(edit, inode);\n    }\n",
    replace: "",
  },
  {
    // In between, the size is not that of the contents any more. One step takes at most 256 pages away. This comes after the one
    // before, because its text is a part of that one.
    name: "hash-stays-until-the-file-is-empty",
    caughtBy: DiskCheck.STATE,
    foundIn: "emptying-ends-between-two-steps",
    file: Crate.WRITES,
    find: "source_of(inode).is_some()",
    replace: "source_of(inode).is_some() && pages_of(inode.row().size().get()) <= 256",
  },
  {
    name: "mark-goes-with-a-new-mode",
    caughtBy: DiskCheck.STATE,
    foundIn: "file-says-what-its-contents-are",
    file: Crate.ATTRIBUTES,
    find: "    let new = Rights::of(row).permitting(who, permissions)?;\n",
    replace:
      "    let new = Rights::of(row).permitting(who, permissions)?.without(abi::layout::mode_flag::OF_IMAGE);\n",
  },
  {
    // The new contents then have the old ones behind them.
    name: "update-keeps-old-pages",
    caughtBy: DiskCheck.GIVES,
    foundIn: "old-contents-had-begun-to-arrive",
    file: Crate.MAKING,
    find: "        let left = clear_pages(edit, file, self.ms, None);\n",
    replace: "        let left = 0;\n",
  },
  {
    // As if what somebody has said about a file of their own were the system image's.
    name: "update-takes-any-file",
    caughtBy: DiskCheck.STATE,
    foundIn: "programs-take-no-names-from-others",
    file: Crate.MAKING,
    find: "mode.is(FileType::File) && mode.has(mode_flag::OF_IMAGE)",
    replace: "mode.is(FileType::File) && row.source().get().is_some()",
  },
  {
    name: "first-step-counts-as-all",
    caughtBy: DiskCheck.REPLIES,
    foundIn: "contents-arrive-in-steps",
    file: Crate.FILLS,
    find: "next >= pages_of(size)",
    replace: "next > 0",
  },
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
    // The disk Worker's side makes this one too, and takes the trap for a fault of its file.
    name: "end-of-a-call-traps-after-a-refused-save",
    caughtBy: RustCheck.MAKES,
    foundIn: "every-block-is-harmed",
    file: Crate.LOADS,
    find: "    area.asked_before().put(0);\n    area.asked_save().put(0);\n",
    replace:
      "    if !head().sync_errno().is(0) {\n        core::arch::wasm32::unreachable();\n    }\n    area.asked_before().put(0);\n    area.asked_save().put(0);\n",
  },
  {
    // Short ones come in its place, and a program can't tell.
    name: "long-write-left-although-there-is-room",
    caughtBy: RustCheck.MAKES,
    foundIn: "old-bytes-behind-a-cut",
    file: Crate.LONG_WRITES,
    find: "!opened(me, fd, step)?.row().kind().is(FileKind::Regular)",
    replace: "true",
  },
  {
    // As for a file that nobody may wait for. A program here would only try again.
    name: "write-is-put-off-for-a-page",
    caughtBy: RustCheck.MAKES,
    foundIn: "old-bytes-behind-a-cut",
    file: Crate.LOADS,
    find: "ask_for(outside, me, fd, step, page, 1)",
    replace: "Errno::EAGAIN.into()",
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
    name: "old-bytes-come-back-behind-a-long-write",
    caughtBy: DiskCheck.CONTENTS,
    foundIn: "old-bytes-behind-a-cut",
    file: Crate.LONG_WRITES,
    find: "        if start > size\n            && let Some(page) = clear_past_end(edit, inode, size, start, spared)?\n        {\n            unused.add(*edit, page);\n        }\n",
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

export const LOCKED_STAT = "page-checks-file-under-the-lock-in-typescript"
/** These are in no module, but in the page's TypeScript that reads what the core says of a file. */
export const diskFaultsInCalls: readonly DiskDefect[] = [
  {
    name: LOCKED_STAT,
    caughtBy: RustCheck.MAKES,
    foundIn: "file-says-what-its-contents-are",
    file: join(import.meta.dir, "volume-calls.ts"),
    find: "() => completed(into, found, this.rows)",
    replace: "() => this.kernel.update(() => completed(into, found, this.rows))",
  },
  {
    name: "program-hears-of-no-names",
    caughtBy: RustCheck.TELLS,
    foundIn: "empty-file-is-emptied",
    file: kernelFile("core", "files-in-rust.ts"),
    find: "    into.nlink = word(At.LINKS)\n",
    replace: "    into.nlink = into.type === FileType.FILE ? 0 : word(At.LINKS)\n",
  },
  {
    name: "page-hears-of-no-names",
    caughtBy: RustCheck.TELLS,
    foundIn: "empty-file-is-emptied",
    file: kernelFile("core", "facts-in-rust.ts"),
    find: "    stat.nlink = this.word(At.LINKS)\n",
    replace: "    stat.nlink = stat.type === FileType.FILE ? 0 : this.word(At.LINKS)\n",
  },
  {
    name: "page-hears-of-another-row",
    caughtBy: RustCheck.TELLS,
    foundIn: "empty-file-is-emptied",
    file: kernelFile("core", "facts-in-rust.ts"),
    find: "    stat.row = row\n",
    replace: "    stat.row = row + 1\n",
  },
  {
    name: "page-does-not-hear-that-contents-are-elsewhere",
    caughtBy: RustCheck.TELLS,
    foundIn: "file-says-what-its-contents-are",
    file: kernelFile("core", "facts-in-rust.ts"),
    find: "      stat.aux = HAS_SOURCE\n",
    replace: "",
  },
]
