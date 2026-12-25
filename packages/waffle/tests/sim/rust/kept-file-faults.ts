/** Faults in how a call of the core in Rust keeps its open file. Those with the name of one in `parts/kept-files/faults.ts` do the same. */
import { ThreadProperty } from "../engine.ts"
import { fault } from "../lock/changes.ts"
import { KeptProperty } from "../parts/kept-files/rules.ts"
import { Crate } from "./crates.ts"

const { ENDS, HELD } = Crate
const { LEFT, ONE_FILE, TOLD } = KeptProperty

export const keptFileFaults = [
  // In TypeScript the other process hears of an end too early. Here whoever lets go of the file next finds it free already, and
  // leaves that call to TypeScript. That fails the run first.
  fault(
    "kept-file-not-counted",
    ThreadProperty.NO_ERROR,
    HELD,
    "        locked.set_hot(me.thread.uses(), Some(file));\n        locked.add_hot(file.row().refs(), 1);\n",
    "        locked.set_hot(me.thread.uses(), Some(file));\n",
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
  // Only this core looks a descriptor up again when it makes a step again.
  fault("file-not-kept", ONE_FILE, HELD, "me.has_threads() && me.thread.uses().is(None)", "false"),
  fault("looked-up-again-after-a-wait", ONE_FILE, HELD, "step.goes_on()", "step.is_later()"),
]
