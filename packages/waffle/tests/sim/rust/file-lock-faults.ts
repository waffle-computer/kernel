/** Faults in the file locks of the core in Rust. Those with the name of one in `parts/file-locks/faults.ts` do the same. */
import { ThreadProperty } from "../engine.ts"
import { fault } from "../lock/changes.ts"
import { FileLocksProperty } from "../parts/file-locks/rules.ts"
import { Crate } from "./crates.ts"

const { BURIAL, FILE_LOCKS, WAITS: WAITING } = Crate
const { ALONE, LEFT, REFUSED, ROWS, WAITS } = FileLocksProperty

export const fileLockFaults = [
  fault(
    "readers-beside-a-writer",
    ALONE,
    FILE_LOCKS,
    "wanted.mode == LockMode::Write || row.mode().is(LockMode::Write)",
    "wanted.mode == LockMode::Write",
  ),
  fault(
    "range-one-byte-too-short",
    ALONE,
    FILE_LOCKS,
    "row.start().get() <= wanted.end && wanted.start <= row.end().get()",
    "row.start().get() < wanted.end && wanted.start <= row.end().get()",
  ),
  fault(
    "rest-of-a-lock-begins-a-byte-late",
    ROWS,
    FILE_LOCKS,
    "    add(\n        me,\n        kind,\n        owner,\n        place,\n        mode,\n        wanted.end + 1,\n        row.end().get(),\n    );\n",
    "    let to = row.end().get();\n    add(me, kind, owner, place, mode, (wanted.end + 2).min(to), to);\n",
  ),
  fault(
    "circle-seen-where-somebody-only-waits",
    REFUSED,
    FILE_LOCKS,
    "            return false;\n",
    "            let all = Slot::first(Slot::count()).map(Slot::lock_wait);\n            return all.filter(|wait| !wait.waiter().is(None)).any(|wait| wait.blocker().get() == owner);\n",
  ),
  fault(
    "refused-by-its-own-lock",
    REFUSED,
    FILE_LOCKS,
    "knows && excludes && meets && !wanted.has_owner_of(row)",
    "knows && excludes && meets",
  ),
  fault(
    "wait-remembered-after-it-is-over",
    REFUSED,
    FILE_LOCKS,
    "            stop_waiting(me, Slot::at(part * u32::BITS + waiting.trailing_zeros()));\n",
    "",
  ),
  fault(
    "whom-a-process-waits-for-is-not-noted",
    ThreadProperty.PROGRESS,
    FILE_LOCKS,
    "        me.set(wait.waiter(), Some(Waiter::of(wanted.kind, wanted.owner)));\n",
    "",
  ),
  fault(
    "part-given-up-and-nobody-told",
    WAITS,
    FILE_LOCKS,
    "    if is_less {\n        wake(me, wanted.place);\n    }\n",
    "",
  ),
  // Somebody may have taken a waiter off the list and not called it yet. That one still has to do it.
  fault(
    "taken-off-the-list-and-not-called",
    WAITS,
    WAITING,
    "            waiting &= waiting - 1;\n",
    "            waiting = 0;\n",
  ),
  // Somebody ended after it had taken a waiter off the list, and before it called that one.
  fault(
    "nobody-looks-again-after-a-death",
    ThreadProperty.PROGRESS,
    BURIAL,
    "        lock::wake_everybody(&mut outside, me.worker);\n",
    "",
  ),
  // Whoever ends between the two leaves only one of them. In TypeScript `row-used-again-without-a-note` and
  // `lock-counted-without-a-note` do that. The types of the core in Rust let nobody change such a word without a note.
  fault(
    "given-up-and-counted-in-two-changes",
    LEFT,
    FILE_LOCKS,
    "    me.set_hot(lock.row().kind(), None);\n",
    "    me.set_hot(lock.row().kind(), None);\n    me.savepoint();\n",
  ),
]
