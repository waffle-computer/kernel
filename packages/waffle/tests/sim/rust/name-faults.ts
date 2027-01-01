import { NamesCheck } from "../disk/search/checks.ts"
import type { SearchMutant } from "../disk/search/suite.ts"
import { RustCheck } from "./call-watch.ts"
import { Crate } from "./crates.ts"

/** How names leave memory, and how a folder is listed. Two programs in folders that don't fit together find these. */
export const nameFaults: readonly SearchMutant[] = [
  {
    // Its row is free then, so nobody can read from the file any more.
    name: "folder-with-an-open-file-leaves",
    caughtBy: RustCheck.MAKES,
    file: Crate.DISK_NAMES,
    find: "row.opens().is(0)",
    replace: "true",
  },
  {
    // Somebody knows it by its row, and another file can get that.
    name: "folder-with-a-watched-file-leaves",
    caughtBy: NamesCheck.WHOLE,
    file: Crate.DISK_NAMES,
    find: "word.get() & bit == 0",
    replace: "true",
  },
  {
    // Whoever looks for one of these names hears that there is none.
    name: "names-leave-and-nobody-knows",
    caughtBy: NamesCheck.ONCE,
    file: Crate.DISK_NAMES,
    find: "        edit.set(row.is_absent(), true);\n",
    replace: "",
  },
  {
    name: "listing-goes-on-behind-the-next-name",
    caughtBy: NamesCheck.LISTS,
    file: Crate.LISTING,
    find: "    let mut next = first_behind(directory, handle, last);\n",
    replace:
      "    let mut next = first_behind(directory, handle, if last > 4 { last + 1 } else { last });\n",
  },
]
