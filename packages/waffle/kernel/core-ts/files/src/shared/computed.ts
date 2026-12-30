/** What a store asks about files that have no inode. Their numbers start at `COMPUTED`. Below 0 is an errno. */
import type { DirSink } from "../store.ts"
import type { Stat } from "../../../../tables/files.ts"

export interface ComputedFiles {
  /** The file `name` in a computed directory, or in the root of such a volume. */
  lookUp(directory: number, name: string): number
  /** The directory above, which can be that root. */
  parentOf(directory: number): number
  /** The path of a directory. */
  pathOf(directory: number): number | string
  typeOf(file: number): number
  /** Where a link leads: another file, or a path to walk. */
  follow(link: number): number | string
  linkText(link: number): number | string
  maySearch(directory: number): boolean
  stat(file: number, out: Stat): number
  /** 0 when it can be opened like this. */
  mayOpen(file: number, flags: number): number
  /** What comes after `cookie`, until `sink` is full. */
  list(directory: number, cookie: number, sink: DirSink): number
}
