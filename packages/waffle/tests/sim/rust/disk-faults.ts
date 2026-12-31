import { join } from "node:path"
import { DiskCheck } from "../disk/checks.ts"
import type { DiskDefect } from "../disk/mutants.ts"
import { kernelFile } from "../disk/sources.ts"
import { RustCheck } from "./call-watch.ts"
import { Crate } from "./crates.ts"

/**
 * What the disk Worker does in the tables. The faults of its own files are in `disk/mutants.ts`. One that is in the core in TypeScript
 * too has the same name here.
 */
const inDiskWorker: readonly DiskDefect[] = [
  {
    // A directory leaves memory although the disk still has a name that was taken away.
    name: "unsaved-names-leave",
    caughtBy: DiskCheck.REPLIES,
    foundIn: "name-goes-during-a-commit",
    file: Crate.DISK_NAMES,
    find: "    if !directory.dirty().is(0) {\n        return false;\n    }\n",
    replace: "",
  },
  {
    // Whoever wrote over the page while the disk read the old one loses that.
    name: "old-page-takes-the-place-of-a-new-one",
    caughtBy: DiskCheck.CONTENTS,
    foundIn: "page-changes-as-soon-as-it-is-expected",
    file: Crate.DISK_CACHE,
    find: "            let is_wanted = at < count && block_of(row, first + at) == Some(block + at as i32);\n",
    replace: "            let is_wanted = at < count;\n",
  },
  {
    name: "old-map-takes-the-place-of-a-new-one",
    caughtBy: DiskCheck.CONTENTS,
    foundIn: "file-gets-a-new-map-while-the-old-one-comes",
    file: Crate.DISK_CACHE,
    find: "word.get() == Place::OnDisk",
    replace: "true",
  },
  {
    name: "cut-places-come-back",
    caughtBy: DiskCheck.CONTENTS,
    foundIn: "file-is-cut-while-its-map-comes",
    file: Crate.DISK_CACHE,
    find: "            let is_there = first_behind(map, entry) < cut;\n",
    replace: "            let is_there = true;\n",
  },
  {
    // The disk was full or refused the write, and nobody writes the page again.
    name: "unwritten-page-counts-as-saved",
    caughtBy: DiskCheck.STATE,
    foundIn: "refused-commit-is-written-over",
    file: Crate.DISK_PAGES,
    find: "place != 0",
    replace: "true",
  },
  {
    name: "file-does-not-say-what-its-contents-are",
    caughtBy: DiskCheck.OPENS,
    foundIn: "file-says-what-its-contents-are",
    file: Crate.DISK_RECORDS,
    find: "text.bytes > 0",
    replace: "text.bytes > 0 && row.mode().get().is(FileType::Link)",
  },
  {
    // As if the pages that a file has already were its contents.
    name: "elsewhere-is-not-saved",
    caughtBy: DiskCheck.OPENS,
    foundIn: "file-says-what-its-contents-are",
    file: Crate.DISK_RECORDS,
    find: "if has_source { store::HAS_SOURCE } else { aux }",
    replace: "if has_source { 0 } else { aux }",
  },
]
/** The same, in the TypeScript around the core. */
const PAGES = kernelFile("core", "disk", "pages.ts")
export const pageFaults: readonly DiskDefect[] = [
  {
    name: "harmed-contents-unnoticed",
    caughtBy: DiskCheck.HARM,
    foundIn: "every-block-is-harmed",
    file: PAGES,
    find: "      if (sum !== sums[i]) return false\n",
    replace: "      if (sum === undefined) return false\n",
  },
  {
    // The program gets zeros and no error.
    name: "unreadable-contents-are-empty",
    caughtBy: DiskCheck.CONTENTS,
    foundIn: "sector-stays-unreadable",
    file: PAGES,
    find: "      return false\n    }\n    for (let i = 0; i < count; i++) {\n",
    replace:
      "      incoming.fill(0)\n      return true\n    }\n    for (let i = 0; i < count; i++) {\n",
  },
]
/** In the calls of programs. */
const inPrograms: readonly DiskDefect[] = [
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
    // In between, the size is not that of the contents any more, and nobody can read what is left. One step takes at most 256 pages
    // away. This comes after the one before, because its text is a part of that one.
    name: "hash-stays-until-the-file-is-empty",
    caughtBy: DiskCheck.REPLIES,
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
    caughtBy: DiskCheck.CONTENTS,
    foundIn: "old-contents-had-begun-to-arrive",
    file: Crate.MAKING,
    find: "        let left = cut_pages(edit, file, most_named(row), 0);\n",
    replace: "        let left = 0;\n",
  },
  {
    // An update was cut off, and the next start finds the new contents and doesn't know of what is left of the old ones.
    name: "update-that-was-cut-off-is-saved-as-it-is",
    caughtBy: DiskCheck.CONTENTS,
    foundIn: "update-ends-between-two-steps",
    file: Crate.DISK_TAKE,
    find: "    renewals::finish(edit, inode);\n",
    replace: "",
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
    find: "            close_apart(outside, me.worker, me.process, fd)?;\n",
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
    find: "    let mut ticket = want.add_one();\n",
    replace: "    let mut ticket = head.sync_want().load().wrapping_add(1);\n",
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
    alsoIn: ["empty-file-is-emptied-on-an-old-clock"],
    file: Crate.FILES,
    find: "wanted.has(flag::TRUNC) && inode.row().mode().get().is(FileType::File)",
    replace:
      "wanted.has(flag::TRUNC) && inode.row().mode().get().is(FileType::File) && !inode.row().size().is(0.0)",
  },
  {
    // The time of the change is new, but not what programs see.
    name: "old-clock-does-not-show",
    caughtBy: DiskCheck.GIVES,
    foundIn: "empty-file-is-emptied-on-an-old-clock",
    file: Crate.INODES,
    find: "    marked.put(modified, times.now);\n    marked.put(changed, times.latest);\n    marked.put(contents, times.latest);\n",
    replace:
      "    if times.now == times.latest {\n        marked.put(modified, times.now);\n    } else {\n        marked.put(modified, row.modified().get());\n    }\n    marked.put(changed, times.latest);\n    marked.put(contents, times.latest);\n",
  },
]
export const diskFaults = inPrograms.concat(inDiskWorker)

export const LOCKED_STAT = "page-checks-file-under-the-lock-in-typescript"
/** These are in no module, but in the page's TypeScript that reads what the core says of a file. */
export const diskFaultsInCalls: readonly DiskDefect[] = [
  {
    name: LOCKED_STAT,
    caughtBy: RustCheck.MAKES,
    foundIn: "file-says-what-its-contents-are",
    file: join(import.meta.dir, "volume-calls.ts"),
    find: "() => completed(into, found, this.rows)",
    replace: "() => { this.kernel.take(); return completed(into, found, this.rows) }",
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
    find: "    stat.nlink = this.word(FOUND.LINKS)\n",
    replace: "    stat.nlink = stat.type === FileType.FILE ? 0 : this.word(FOUND.LINKS)\n",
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
