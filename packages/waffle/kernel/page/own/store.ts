/**
 * The page's own calls to the file store. Paths are those of the page, see `files/paths.ts`, and errors are `VfsErrnoError`.
 *
 * Reading and writing a file goes by its mode, as for the programs' user, but the page may also change what belongs to the
 * system. All other calls act as root, but behind a link only as that user, see `files/rights.ts`. What the page makes
 * belongs to the programs' user, so that programs can change it.
 */
import type { PageFiles } from "../page-files.ts"
import { Contents } from "./files/contents.ts"
import { Saving } from "./files/saving.ts"
import { Steps } from "./files/steps.ts"
import { Tree } from "./files/tree.ts"
import { Ways } from "./files/ways.ts"

export class PageStore {
  readonly contents: Contents
  readonly tree: Tree
  readonly ways: Ways

  constructor(
    files: PageFiles,
    /** Those that the end of the runtime waits for. */
    steps = new Steps(files),
    readonly saving = new Saving(files, steps),
  ) {
    this.ways = new Ways(files, steps)
    this.tree = new Tree(files, steps, this.ways)
    this.contents = new Contents(files, steps, this.ways, saving)
  }
}
