/** What a page that is left finds when it looks through all files, and a program takes a name away meanwhile. */
import { ROOT_INO } from "../../../../kernel/tables/files.ts"
import type { Note } from "../../threads.ts"
import { N, PAGE, Saw } from "./plan.ts"

/** The removal can fall between the directory time and either link check, in `lastChange` or in `onlyBelow`. */
export class LeftLook {
  private hasReadDirectory = false
  private isDirectoryOld = false
  /** These have lost their names since the page read the time of the directory, which it has not seen change. */
  private readonly gone = new Set<number>()
  sawSplitRead = false

  add(note: Note): void {
    const { actor, kind, a: ino, b: links } = note
    if (actor === PAGE) this.ofPage(kind, ino, links)
    else this.ofProgram(kind, ino)
  }
  private ofPage(kind: number, ino: number, links: number): void {
    if (kind === N.LEAVES) this.begin()
    if (kind === Saw.TIME_READ && ino === ROOT_INO) this.readsDirectory()
    if (kind === Saw.LINKS_READ && links === 0 && this.gone.has(ino)) this.sawSplitRead = true
  }
  private ofProgram(kind: number, ino: number): void {
    if (kind === Saw.TIME_CHANGED && ino === ROOT_INO) this.isDirectoryOld = this.hasReadDirectory
    if (kind === Saw.NAME_LOST && this.isDirectoryOld) this.gone.add(ino)
  }
  private begin(): void {
    this.hasReadDirectory = false
    this.isDirectoryOld = false
    this.sawSplitRead = false
    this.gone.clear()
  }
  /** Whatever was changed before this, it has seen. */
  private readsDirectory(): void {
    this.hasReadDirectory = true
    this.isDirectoryOld = false
    this.gone.clear()
  }
}
