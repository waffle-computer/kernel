/** Wrong times of files. No bytes and no names are wrong then, but `make`, `git` and a page's caches go by them. */
import { DiskCheck } from "../disk/checks.ts"
import type { DiskDefect } from "../disk/mutants.ts"
import { RustCheck } from "./call-watch.ts"
import { Crate } from "./crates.ts"

const clockFault = (
  name: string,
  foundIn: DiskDefect["foundIn"],
  file: string,
  find: string,
  replace: string,
): DiskDefect => ({ name, caughtBy: DiskCheck.GIVES, foundIn, file, find, replace })

/** The running kernel shows the right times, and the disk has others. */
const savedFault = (...fault: Parameters<typeof clockFault>): DiskDefect => ({
  ...clockFault(...fault),
  caughtBy: DiskCheck.STATE,
})

/** It takes no lock, so the page and a program that ask afterwards hear different times. Without a question nobody notices. */
const toldTwice = (...fault: Parameters<typeof clockFault>): DiskDefect => ({
  ...clockFault(...fault),
  caughtBy: RustCheck.TELLS,
})

const {
  ATTRIBUTES,
  CREATE,
  DISK_NAMES,
  DISK_RECORDS,
  FILLS,
  INODES,
  LONG_WRITES,
  MAKING,
  NAMES,
  READS,
  WRITES,
} = Crate

/** What programs hear. */
const SHOWN = "if is_put_back { clock } else { latest }"
const NEXT_TIME = "if clock > last { clock } else { last + 1 }"
const IS_PUT_BACK = "(last >> 32) - (clock >> 32) > 1"
/** Both times of a directory whose names have changed. */
const OF_DIRECTORY =
  "    marked.put(modified, times.now);\n    marked.put(changed, times.latest);\n    dirty_inode(edit, inode);\n"
/** Something has another name. */
const RENAMED =
  "        edit.set(inode.row().changed(), times.latest);\n        dirty_inode(edit, inode);\n        if gets_parent {\n            edit.set(inode.row().parent(), Some(to));\n            edit.add(from.row().links(), -1);\n            edit.add(to.row().links(), 1);\n        }\n"
const LINKED =
  "        edit.set(inode.row().changed(), times.latest);\n        dirty_inode(edit, inode);\n        touch_directory(edit, parent, times);\n"
const WRITES_NOTHING =
  "    if is_list || kind == Some(FileKind::Regular) {\n        return Ok::<u32, Refusal>(0).into();\n    }\n"
const NAME_LOST = "    edit.set(row.changed(), times.latest);\n    dirty_inode(edit, inode);\n"

export const clockFaults: readonly DiskDefect[] = [
  clockFault(
    "clock-shows-though-nobody-put-it-back",
    "empty-file-is-emptied-in-one-millisecond",
    INODES,
    SHOWN,
    "clock",
  ),
  clockFault(
    "clock-that-was-put-back-never-shows",
    "empty-file-is-emptied-on-an-old-clock",
    INODES,
    SHOWN,
    "latest",
  ),
  clockFault(
    "clock-shows-when-it-is-a-little-behind",
    "clock-is-a-little-behind",
    INODES,
    IS_PUT_BACK,
    "clock < last",
  ),
  clockFault(
    "clock-shows-only-a-long-way-back",
    "clock-is-some-seconds-behind",
    INODES,
    IS_PUT_BACK,
    "(last >> 32) - (clock >> 32) > 3",
  ),
  clockFault(
    "next-change-is-a-microsecond-later",
    "times-of-every-change-on-an-old-clock",
    INODES,
    NEXT_TIME,
    "if clock > last { clock } else { last + 1_000 }",
  ),
  clockFault(
    "two-changes-have-one-time",
    "times-of-every-change",
    INODES,
    NEXT_TIME,
    "if clock > last { clock } else { last }",
  ),
  clockFault(
    "times-do-not-follow-the-clock",
    "times-of-every-change",
    INODES,
    NEXT_TIME,
    "last + 1",
  ),
  clockFault(
    "directory-keeps-its-modified-time",
    "times-of-every-change",
    INODES,
    OF_DIRECTORY,
    "    marked.put(modified, row.modified().get());\n    marked.put(changed, times.latest);\n    dirty_inode(edit, inode);\n",
  ),
  clockFault(
    "directory-keeps-the-time-of-its-change",
    "times-of-every-change",
    INODES,
    OF_DIRECTORY,
    "    marked.put(modified, times.now);\n    marked.put(changed, row.changed().get());\n    dirty_inode(edit, inode);\n",
  ),
  clockFault(
    "directory-shows-no-old-clock",
    "times-of-every-change-on-an-old-clock",
    INODES,
    OF_DIRECTORY,
    "    marked.put(modified, times.latest);\n    marked.put(changed, times.latest);\n    dirty_inode(edit, inode);\n",
  ),
  clockFault(
    "written-file-was-changed-when-the-clock-says",
    "times-of-every-change-on-an-old-clock",
    INODES,
    "mode.has(MARKS)",
    "{ edit.set(row.changed(), times.now); true }",
  ),
  clockFault(
    "version-of-contents-goes-by-the-clock",
    "times-of-every-change-on-an-old-clock",
    INODES,
    "mode.has(MARKS)",
    "{ edit.set(row.contents(), times.now); true }",
  ),
  clockFault(
    "write-counts-as-read",
    "times-of-every-change",
    INODES,
    "mode.has(MARKS)",
    "{ edit.set(row.accessed(), times.now); true }",
  ),
  clockFault(
    "new-file-shows-no-old-clock",
    "new-files-on-an-old-clock",
    CREATE,
    "marked.fill(new.field(Inode::modified), times.now);",
    "marked.fill(new.field(Inode::modified), times.latest);",
  ),
  clockFault(
    "new-file-was-changed-when-the-clock-says",
    "new-files-on-an-old-clock",
    CREATE,
    "marked.fill(new.field(Inode::changed), times.latest);",
    "marked.fill(new.field(Inode::changed), times.now);",
  ),
  clockFault(
    "new-file-was-never-read",
    "times-of-every-change",
    CREATE,
    "marked.fill(new.field(Inode::accessed), times.now);",
    "marked.fill(new.field(Inode::accessed), 0);",
  ),
  clockFault(
    "new-name-leaves-its-directory-alone",
    "times-of-every-change",
    CREATE,
    "        touch_directory(edit, parent, times);\n",
    "        dirty_inode(edit, parent);\n",
  ),
  clockFault(
    "new-mode-counts-as-a-write",
    "times-of-every-change",
    ATTRIBUTES,
    "old.is(FileType::Dir) && (old.bits() ^ new.bits()) & SEARCH != 0",
    "{ edit.open(inode); edit.set(row.modified(), Times::take(edit.quiet(), ms).now); false }",
  ),
  clockFault(
    "new-mode-comes-at-no-time",
    "times-of-every-change",
    ATTRIBUTES,
    "old.is(FileType::Dir) && (old.bits() ^ new.bits()) & SEARCH != 0",
    "{ edit.open(inode); edit.set(row.mode(), new); dirty_inode(edit, inode); return Ok(()); }",
  ),
  clockFault(
    "rename-leaves-the-file-alone",
    "times-of-every-change",
    NAMES,
    RENAMED,
    RENAMED.slice(RENAMED.indexOf("\n") + 1),
  ),
  clockFault(
    "second-name-leaves-the-file-alone",
    "times-of-every-change",
    NAMES,
    LINKED,
    "        dirty_inode(edit, inode);\n        touch_directory(edit, parent, times);\n",
  ),
  clockFault(
    "lost-name-leaves-the-file-alone",
    "times-of-every-change",
    NAMES,
    NAME_LOST,
    "    dirty_inode(edit, inode);\n",
  ),
  clockFault(
    "replaced-file-keeps-the-time-of-its-change",
    "times-of-every-change",
    NAMES,
    "lose_name(edit, to, old, times)",
    "lose_name(edit, to, old, Times { latest: old.row().changed().get(), ..times })",
  ),
  clockFault(
    "file-that-loses-a-name-keeps-the-time-of-its-change",
    "times-of-every-change",
    NAMES,
    "lose_name(edit, parent, inode, times)",
    "lose_name(edit, parent, inode, Times { latest: inode.row().changed().get(), ..times })",
  ),
  clockFault(
    "rename-leaves-the-old-directory-alone",
    "times-of-every-change",
    NAMES,
    "        touch_directory(edit, from, times);\n",
    "        dirty_inode(edit, from);\n",
  ),
  clockFault(
    "rename-leaves-the-new-directory-alone",
    "times-of-every-change",
    NAMES,
    "            touch_directory(edit, to, times);\n",
    "        dirty_inode(edit, to);\n",
  ),
  clockFault(
    "unlink-leaves-its-directory-alone",
    "times-of-every-change",
    NAMES,
    "        // The directory first. A page looks without the lock whether anything is unsaved, and a file without a name doesn't count.\n        touch_directory(edit, parent, times);\n",
    "        dirty_inode(edit, parent);\n",
  ),
  clockFault(
    "write-keeps-the-modified-time",
    "times-of-every-change",
    WRITES,
    "    let times = Times::take(edit.quiet(), ms);\n",
    "    let times = Times { now: row.modified().get(), ..Times::take(edit.quiet(), ms) };\n",
  ),
  clockFault(
    "write-of-nothing-counts-as-a-write",
    "times-of-every-change",
    WRITES,
    WRITES_NOTHING,
    `    if kind == Some(FileKind::Regular) {
        let ms = host::now(&outside);
        return ground::edit::edit(&mut outside, me.worker, |edit| {
            let Target { inode, .. } = target_of(Some(edit.quiet()), me, fd, step)?;
            edit.open(inode);
            let times = Times::take(edit.quiet(), ms);
            touch_file(edit, inode, inode.row().size().get(), times, Some(me.process));
            Ok::<u32, Refusal>(0)
        })
        .into();
    }
`,
  ),
  clockFault(
    "new-length-keeps-the-modified-time",
    "times-of-every-change",
    WRITES,
    "touch_file(edit, inode, size, Times::take(edit.quiet(), ms), Some(by));\n",
    "touch_file(edit, inode, size, Times { now: row.modified().get(), ..Times::take(edit.quiet(), ms) }, Some(by));\n",
  ),
  clockFault(
    "no-length-keeps-the-modified-time",
    "times-of-every-change",
    WRITES,
    "touch_file(edit, inode, size, Times::take(edit.quiet(), ms), by);\n",
    "touch_file(edit, inode, size, Times { now: inode.row().modified().get(), ..Times::take(edit.quiet(), ms) }, by);\n",
  ),
  clockFault(
    "long-write-keeps-the-modified-time",
    "times-of-every-change",
    LONG_WRITES,
    "        let times = Times::take(edit.quiet(), self.ms);\n",
    "        let times = Times { now: inode.row().modified().get(), ..Times::take(edit.quiet(), self.ms) };\n",
  ),
  clockFault(
    "update-keeps-the-modified-time",
    "times-of-every-change",
    MAKING,
    "touch_file(edit, file, order.size(), times, None);\n",
    "touch_file(edit, file, order.size(), Times { now: row.modified().get(), ..times }, None);\n",
  ),
  clockFault(
    "contents-that-arrive-count-as-a-write",
    "times-of-every-change",
    FILLS,
    "    forget_source(edit, inode);\n    dirty_inode(edit, inode);\n",
    "    forget_source(edit, inode);\n    edit.set(inode.row().modified(), ground::tables::store::head().latest().get() + 1);\n    dirty_inode(edit, inode);\n",
  ),
  // The next two change a time that no later change shows. A mount reads each file from its start, which would show the first one too early.
  toldTwice(
    "read-of-a-part-says-when-it-was",
    "calls-that-change-nothing",
    READS,
    "        let copied = self.copy(me.area().stage(), position, bytes);\n",
    "        let copied = (if position > 0.0 { self.row.accessed().without_lock().put(head().latest().get() + 1) }, self.copy(me.area().stage(), position, bytes)).1;\n",
  ),
  clockFault(
    "update-touches-the-file-of-a-user",
    "calls-that-change-nothing",
    MAKING,
    "mode.is(FileType::Link) && row.modified().is(0)",
    `if order.kind == Making::Later && mode.is(FileType::File) && !is_of_image {
            self.edit.open(there);
            self.edit.set(row.accessed(), self.ms as i64 * 1_000_000);
            false
        } else {
            mode.is(FileType::Link) && row.modified().is(0)
        }`,
  ),
  savedFault(
    "mount-takes-one-time-for-the-other",
    "times-of-every-change-on-an-old-clock",
    DISK_NAMES,
    "from.long(saved::MTIME) as i64",
    "from.long(saved::CTIME) as i64",
  ),
  savedFault(
    "mount-forgets-the-time-of-the-last-read",
    "times-of-every-change-on-an-old-clock",
    DISK_NAMES,
    "from.long(saved::ATIME) as i64",
    "from.long(saved::MTIME) as i64",
  ),
  savedFault(
    "disk-has-no-version-of-the-contents",
    "times-of-every-change-on-an-old-clock",
    DISK_RECORDS,
    "if is_same { 0 } else { contents as u64 }",
    "if is_same { 0 } else { 0 }",
  ),
]
