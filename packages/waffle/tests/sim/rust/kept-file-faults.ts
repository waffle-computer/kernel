/** Faults in how a call of the core in Rust keeps its open file. Those with the name of one in `parts/kept-files/faults.ts` do the same. */
import { fault } from "../lock/changes.ts"
import { KeptProperty } from "../parts/kept-files/rules.ts"
import { PartProperty } from "../parts/rules.ts"
import { Crate } from "./crates.ts"

const { ENDS, HELD, PIPES } = Crate
const { ANSWERS, END, LEFT, ONE_FILE, TOLD } = KeptProperty

export const keptFileFaults = [
  // In many runs the call finds its file free then, and tries again for ever.
  fault(
    "kept-file-not-counted",
    END,
    HELD,
    "        locked.set_hot(thread.uses(), Some(file));\n        locked.add_hot(file.row().refs(), 1);\n",
    "        locked.set_hot(thread.uses(), Some(file));\n",
  ),
  fault(
    "kept-file-let-go-and-still-open",
    LEFT,
    HELD,
    "            drop_use(locked, me.thread, word);\n",
    "            locked.set(word, None);\n",
  ),
  fault(
    "thread-leaves-with-the-file-of-its-call",
    LEFT,
    ENDS,
    "    drop_use(me, row, row.uses());\n",
    "",
  ),
  fault("told-to-leave-and-not-called", TOLD, ENDS, "        me.wake(slot);\n", ""),
  fault(
    "called-and-not-told-to-leave",
    TOLD,
    ENDS,
    "            me.set(thread.kill(), Some(why));\n",
    "            if slot != home {\n                me.set(thread.kill(), Some(why));\n            }\n",
  ),
  fault(
    "first-thread-is-over-and-takes-signals",
    PartProperty.TABLES,
    ENDS,
    "        me.set(row.blocked(), SignalSet::ALL);\n",
    "",
  ),
  fault(
    "reader-told-of-the-end-too-early",
    ANSWERS,
    PIPES,
    "take_out(locked, me, pipe, there, bytes, step)",
    "if row.writers().is(0) { 0 } else { take_out(locked, me, pipe, there, bytes, step) }",
  ),
  // Only this core looks a descriptor up again when it makes a step again.
  fault(
    "file-not-kept",
    ONE_FILE,
    HELD,
    "    if me.has_threads() {\n        hold_always(locked, me.thread, file);\n    }\n",
    "",
  ),
  fault("looked-up-again-after-a-wait", ONE_FILE, HELD, "step.goes_on()", "step.is_later()"),
]
