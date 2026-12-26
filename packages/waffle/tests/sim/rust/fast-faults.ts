/**
 * Faults in the short calls of the core in Rust, which take the lock by themselves. Those with the name of one in
 * `parts/fast/faults.ts` do the same. The others of that list are not here:
 *
 * - `goes-on-after-its-mark` and `gives-the-lock-back-and-tells-nobody`: in Rust every change takes the lock in the same place and
 *   gives it back in the same place. So these are `told-to-stop-and-takes-the-lock` and `freed-and-nobody-told` in `planted.ts`,
 *   which this suite has to find too.
 * - `asks-and-goes-on`: with both cores the same code in TypeScript asks.
 */
import { fault } from "../lock/changes.ts"
import { LockProperty } from "../lock/properties.ts"
import { FastProperty } from "../parts/fast/rules.ts"
import { TABLES } from "../parts/rules.ts"
import { Crate } from "./crates.ts"

const { FILES, LOCK } = Crate

/** The change that `dup` makes. */
const NOTES = `            let refs = change.note_hot(file.row().refs());
            let descriptor = change.note_hot(me.place(place));
            let high = change.note_hot(me.process.fd_high());
`
const MARKS = `            let marked = match dropped {
                Some(dropped) => dropped.go(change.notes()),
                None => change.mark(),
            };
`
const COUNTS = `            // Both may be the same file.
            marked.put(refs, refs.get() + 1);
`
const PUTS = `            marked.put(descriptor, Some(Descriptor::new(file, closes_with_exec)));
            if place.index() >= high.get() {
                marked.put(high, place.index() + 1);
            }
`
const COUNTS_AT_ONCE = `            let count = file.row().refs();
            count.without_lock().put(count.get() + 1);
`

export const fastFaults = [
  fault(
    "gives-back-a-lock-that-was-taken-over",
    LockProperty.ALONE,
    LOCK,
    "    if replace(store::LOCK_OWNER, mine, 0) {\n        head().lock().notify(1);\n    }\n",
    "    head().lock().store(0 & mine);\n    head().lock().notify(1);\n",
  ),
  // The other end of the pipe, with its count kept right.
  fault(
    "copy-names-the-other-end",
    FastProperty.ANSWERS,
    FILES,
    "            let file = me.descriptor(fd).ok_or(Errno::EBADF)?.file();\n",
    "            let file = me.descriptor(fd ^ 1).ok_or(Errno::EBADF)?.file();\n",
  ),
  fault(
    "counts-one-more-before-it-is-noted",
    TABLES,
    FILES,
    NOTES + MARKS + COUNTS + PUTS,
    NOTES + COUNTS_AT_ONCE + MARKS + PUTS,
  ),
]
