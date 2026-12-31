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
