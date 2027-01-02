import { NamesCheck } from "../disk/search/checks.ts"
import type { SearchMutant } from "../disk/search/suite.ts"
import { WorldProperty } from "../engine.ts"
import type { SeedFault } from "../seed-tests.ts"
import { Crate } from "./crates.ts"

export const tableStays = {
  name: "a-removed-folder-keeps-its-table",
  caughtBy: WorldProperty.NO_UNHANDLED_ERROR,
  expectedCause: "scenario: Error: the kernel's tables are broken",
  file: Crate.DISK_TAKE,
  find: "        lose_table(edit, inode);\n",
  replace: "",
} satisfies SearchMutant & SeedFault

/** How names leave memory, and how a folder is listed. Two programs in folders that don't fit together find these. */
export const nameFaults: readonly (SearchMutant & SeedFault)[] = [
  {
    name: "a-name-stays-in-the-table-when-it-comes",
    caughtBy: NamesCheck.ONCE,
    file: Crate.SINGLE_NAME,
    find: "        remove(edit, table, hash, given.cookie);\n",
    replace: "",
  },
  {
    name: "a-name-leaves-without-an-entry",
    caughtBy: NamesCheck.ONCE,
    file: Crate.DISK_NAMES,
    find: "super::away::add(edit, table, row.hash().get(), row.cookie().get())",
    replace: "true",
  },
  {
    name: "a-page-of-an-answer-never-goes-back",
    caughtBy: NamesCheck.WHOLE,
    file: Crate.HELD_PAGES,
    find: "        unused.add_held(locked, HeldPage(page));\n",
    replace: "",
  },
  tableStays,
  {
    // The core frees no row of an open file, and stops there. The disk Worker makes most of these calls.
    name: "folder-with-an-open-file-leaves",
    caughtBy: WorldProperty.NO_UNHANDLED_ERROR,
    expectedCause: "scenario: Error: the kernel's tables are broken",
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
    find: "        edit.set(row.absent(), Absent::All);\n",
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
  {
    // Only a deletion gives a full disk room again.
    name: "full-disk-refuses-to-remove",
    caughtBy: NamesCheck.REPLIES,
    file: Crate.NAMES,
    find: "        has_type(inode, wants_directory)?;\n",
    replace:
      "        if lacks_room(parent.row().volume().get()) {\n            return Err(no_room(edit, parent.row().volume().get(), 0));\n        }\n        has_type(inode, wants_directory)?;\n",
  },
]
