/** A page of a file that only the disk has. Nothing here reads a variable or a file, because pages load it too. */
import { FIRST_PROCESS_LOAD } from "../../../kernel/core-ts/combined/kernel/memory.ts"
import {
  COLD_MAP,
  InodeField,
  LoadField,
  LoadState,
} from "../../../kernel/core-ts/files/src/shared/layout.ts"
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Head } from "../core.ts"

/** A file of which only the disk has a page, the first one or another. The test is the disk, and answers the first process. */
export class ColdFile {
  private readonly w: Int32Array
  private readonly page: number
  private readonly question: number
  private readonly kept: number
  constructor(
    private readonly h: Hand,
    path: string,
    private readonly index = 0,
  ) {
    const { words, at } = h.world
    this.w = words.subarray(at.base)
    this.page = at.inode + h.look(path).ino * InodeField.WORDS + InodeField.DIRECT + index
    this.question = Head.LOADS + (FIRST_PROCESS_LOAD + h.task.slot) * LoadField.WORDS
    this.kept = this.w[this.page]!
    this.w[this.page] = COLD_MAP
  }
  /** What became of the last question, for this page or another one. */
  get state(): number {
    return this.w[this.question + LoadField.STATE]!
  }
  get isAsked(): boolean {
    return this.state === LoadState.ASKED && this.w[this.question + LoadField.FIRST] === this.index
  }
  /** So many pages from this one on are asked for. */
  get count(): number {
    return this.w[this.question + LoadField.COUNT]!
  }
  /** The disk brings the page, and wakes whoever is on the list by then. */
  answer(): void {
    this.comeBack()
    this.answerInVain()
  }
  comeBack(): void {
    this.w[this.page] = this.kept
  }
  leave(): void {
    this.w[this.page] = COLD_MAP
  }
  /** Whether the file has the page that came back, and not another one in its place. */
  get isBack(): boolean {
    return this.w[this.page] === this.kept
  }
  /** The page has to make room for another one before the call sees it. */
  answerInVain(): void {
    this.w[this.question + LoadField.STATE] = LoadState.DONE
    this.h.world.kernel.wakeDiskWaiters()
  }
}
