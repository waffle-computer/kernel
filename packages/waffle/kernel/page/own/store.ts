/**
 * The page's own calls to the file store. Paths are those of the page, see `files/paths.ts`, and errors are `VfsErrnoError`.
 *
 * Reading and writing a file goes by its mode, as for the programs' user, but the page may also change what belongs to the
 * system. All other calls act as root, but behind a link only as that user, see `files/rights.ts`. What the page makes
 * belongs to the programs' user, so that programs can change it.
 */
import type { Files, PageFiles } from "../../core.ts"
import { Contents } from "./files/contents.ts"
import { Saving } from "./files/saving.ts"
import { Steps } from "./files/steps.ts"
import { Tree } from "./files/tree.ts"

export class PageStore {
  readonly contents: Contents
  readonly tree: Tree
  readonly saving: Saving
  private readonly steps: Steps

  /** `inRust` has the same calls in Rust, as far as they are there. */
  constructor(files: Files, inRust?: () => PageFiles | undefined) {
    this.steps = new Steps(files, inRust)
    this.saving = new Saving(files, this.steps)
    this.tree = new Tree(files, this.steps)
    this.contents = new Contents(files, this.steps, this.tree, this.saving)
  }
  /** No more calls from here on. Settled once those that run are over, see `Steps.end`. */
  end(limitMs?: number): Promise<void> {
    return this.steps.end(limitMs)
  }
}
