/**
 * Faults in the file locks of the core in Rust. Those with the name of one in `parts/file-locks/faults.ts` do the same.
 *
 * `row-used-again-without-a-note` is missing, because it does no harm here. An undo brings back the lock in such a row only when
 * the same call has given it up before, and then both locks have the same owner. The core in TypeScript clears all words of the row
 * first, so nobody may own what comes back. This one stores the same owner once more. It has ended, so it loses all its locks.
 */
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
    "flock-in-the-way-of-bytes",
    REFUSED,
    FILE_LOCKS,
    "row.kind().is(Some(LockKind::Flock)) == is_flock",
    "true",
  ),
  fault(
    "close-takes-the-locks-on-every-file",
    ROWS,
    FILE_LOCKS,
    "    give_up(me, place, pid.into(), Loss::Ranges);\n",
    `    for lock in LockId::first(LockId::MOST) {
        let other = lock.row().place().get();
        give_up(me, other.unwrap_or(place), pid.into(), Loss::Ranges);
    }
`,
  ),
  fault(
    "given-up-by-a-close-and-nobody-told",
    WAITS,
    FILE_LOCKS,
    "    if !global::locks().is(before) {\n        wake(me, place);\n    }\n",
    "    if !global::locks().is(before) && !matches!(loss, Loss::Ranges) {\n        wake(me, place);\n    }\n",
  ),
  // Whoever asks last waits for one that waits for one that waits for it.
  fault(
    "looks-only-two-steps-far-for-a-circle",
    ThreadProperty.PROGRESS,
    FILE_LOCKS,
    "0..Slot::count()",
    "0..2",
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
  // It counts one that is given up. Whoever ends right after that leaves the lock, and nobody counts it any more.
  fault(
    "lock-counted-without-a-note",
    LEFT,
    FILE_LOCKS,
    "    me.add_hot(global::locks(), -1);\n",
    "    global::locks().without_lock().count(-1);\n",
  ),
  // Whoever ends between the two leaves only one of them.
  fault(
    "given-up-and-counted-in-two-changes",
    LEFT,
    FILE_LOCKS,
    "    me.set_hot(lock.row().kind(), None);\n",
    "    me.set_hot(lock.row().kind(), None);\n    me.savepoint();\n",
  ),
]
