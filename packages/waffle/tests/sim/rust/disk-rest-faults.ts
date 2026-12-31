/** Faults in who wakes the disk Worker while another tab has the file, and in what it asks. */
import { fault } from "../lock/changes.ts"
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
]
