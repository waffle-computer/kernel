/** Faults in who wakes the disk Worker while another tab has the file, and in what it asks. */
import { kernelFile } from "../disk/sources.ts"
import { change, fault } from "../lock/changes.ts"
import { RestExtra, RestProperty } from "../parts/disk-rest/properties.ts"
import { Crate } from "./crates.ts"

export const diskRestFaults = [
  // A program has said that the disk Worker is awake and ends before it wakes it. Then nobody does.
  fault(
    "disk-not-woken-after-a-lost-program",
    RestProperty.HEARD,
    Crate.LOCK,
    "    head().disk_state().store(DiskState::Awake);\n    head().disk_wake().wake();\n",
    "",
  ),
  // It sleeps, and the program ends when its change is whole and before it wakes it. The next change of another one would.
  fault(
    "sleeping-disk-not-woken-after-a-lost-program",
    RestProperty.HEARD,
    Crate.LOCK,
    "    head().disk_state().store(DiskState::Awake);\n    head().disk_wake().wake();\n",
    "    if !matches!(head().disk_state().load(), Some(DiskState::Idle)) {\n        head().disk_state().store(DiskState::Awake);\n        head().disk_wake().wake();\n    }\n",
  ),
  // Then the first change that lasts wakes nobody, because the disk Worker believes that it has heard of one.
  fault(
    "file-without-a-name-counts",
    RestProperty.HEARD,
    Crate.DISK_UNSAVED,
    "!row.links().is(0)",
    "!row.dirty().is(0)",
  ),
  fault(
    "looks-again-left-out",
    RestExtra.ONCE,
    Crate.DISK_UNSAVED,
    "looks_again != 0 && has_changes()",
    "looks_again > 1 && has_changes()",
  ),
  // It ends before the wake and has no lock, so nobody puts that right.
  fault(
    "said-to-be-awake-before-a-sync-wakes-it",
    RestProperty.HEARD,
    Crate.SAVES,
    "    if ticket == 0 {\n        ticket = want.add_one();\n    }\n",
    "    if ticket == 0 {\n        ticket = want.add_one();\n    }\n    head.disk_state().without_lock().store(abi::layout::DiskState::Awake);\n",
  ),
]
/** It sees a change that is not over. When the program ends, that is taken back, and the next change wakes nobody. */
export const looksWithoutTheLock = fault(
  "looks-at-the-files-without-the-lock",
  RestProperty.HEARD,
  kernelFile("..", "store", "disk", "disk-loop.ts"),
  "listen(isSaveOpen(this.job.w), looksAgain)",
  "listen(hasUnsaved(this.job), looksAgain)",
)
const UNSAVED = kernelFile("..", "store", "disk", "unsaved.ts")
const LOST_CHANGES = kernelFile("page", "own", "lost-changes.ts")
/** What a page that is left can overlook while a file loses its name. None of them is the known one, see `parts/disk-rest/look.ts`. */
export const leftWithoutANote = [
  // The name went before the page read when the directory was last changed.
  fault(
    "directory-overlooked-by-a-page-that-is-left",
    RestExtra.LEFT,
    UNSAVED,
    "changed <= time || w[inode + InodeField.NLINK] === 0 ||",
    "changed <= time || ino === 1 || w[inode + InodeField.NLINK] === 0 ||",
  ),
  // The name went after the page had seen it.
  fault(
    "page-that-is-left-wants-two-equal-looks",
    RestExtra.LEFT,
    LOST_CHANGES,
    "if (time <= saved ||",
    "if (time <= saved || lastChange(files, EMPTIED).time !== time ||",
  ),
  // The program ends before it has taken the name away.
  fault(
    "page-that-is-left-waits-for-no-change",
    RestExtra.LEFT,
    LOST_CHANGES,
    "if (!hasUnsaved(files)) return undefined",
    "if (Atomics.load(w, Head.LOCK) !== 0 || !hasUnsaved(files)) return undefined",
  ),
]

/**
 * The disk Worker is woken before a program has the lock, and with the fault not when the change is over. While the program has the lock
 * an early wake would do no harm, because the disk Worker needs it to look. That makes two places, so there is a suite for the first.
 */
export const wokenEarly = change(
  "woken-before-the-lock",
  Crate.LOCK,
  "        if take(worker) {\n            Some(Held { worker })\n",
  "        tell_disk();\n        if take(worker) {\n            Some(Held { worker })\n",
)
export const onlyWokenEarly = fault(
  "woken-only-before-the-change",
  RestProperty.HEARD,
  Crate.EDIT,
  "        if what & at_end::TO_SAVE != 0 {\n            tell_disk();\n        }\n",
  "",
)
