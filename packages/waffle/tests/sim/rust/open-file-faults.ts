/** Faults in how a change of a file is put back or finished, and in who still has the file open. */
import { fault } from "../lock/changes.ts"
import { OpenFilesProperty } from "../parts/open-files/rules.ts"
import { PartProperty } from "../parts/rules.ts"
import { Crate } from "./crates.ts"

const { FILLS, NAMES, UNDO } = Crate

export const openFileFaults = [
  // A file without a name that nobody has open any more waits to be freed. Whoever frees it next doesn't see that the page has it again.
  fault(
    "kept-though-it-is-about-to-be-freed",
    OpenFilesProperty.READABLE,
    FILLS,
    "!is_dying(inode) && !is_coming(inode)",
    "!is_coming(inode)",
  ),
  // The page knows only the row. Another file can be there by now, which waits for nothing.
  fault(
    "keeps-whatever-is-in-the-row",
    OpenFilesProperty.SAME,
    FILLS,
    "source_of(inode).is_some_and(|it| is_same(it, source))",
    "source_of(inode).is_none_or(|it| is_same(it, source))",
  ),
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
    PartProperty.SETTLED,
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
