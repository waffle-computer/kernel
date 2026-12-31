/** Faults in how a change of a file is put back or finished, and in who still has the file open. */
import { fault } from "../lock/changes.ts"
import { OpenFilesProperty } from "../parts/open-files/rules.ts"
import { PartProperty } from "../parts/rules.ts"
import { Crate } from "./crates.ts"

const { NAMES, UNDO } = Crate
const { READABLE } = OpenFilesProperty

export const openFileFaults = [
  // Whoever puts a change back can end right after that, and the next one does it again.
  fault(
    "put-back-twice-and-closed-again",
    PartProperty.SETTLED,
    UNDO,
    "entry.before.get().wrapping_add(2)",
    "entry.word().get().wrapping_add(1)",
  ),
  fault(
    "finished-twice-and-closed-again",
    READABLE,
    UNDO,
    "is_sequence(word) && word.get() & 1 != 0",
    "is_sequence(word)",
  ),
  fault(
    "last-close-while-somebody-has-it-open",
    PartProperty.TABLES,
    NAMES,
    "    me.add(opens, -1);\n",
    "    me.add(opens, -2);\n",
  ),
]
