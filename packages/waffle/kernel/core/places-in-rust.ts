/** The files of installed programs, for `Places`. In a step that first looks and then changes something, it changes only what it has seen. */
import { Errno, type Stat } from "../core-ts/files/src/store.ts"
import type { Facts } from "./facts-in-rust.ts"
import type { FilesInRust } from "./files-in-rust.ts"
import type { ListsInRust, Patient } from "./lists-in-rust.ts"
import { Making } from "./making.ts"
import type { PageCore } from "./page.ts"

const PROGRAM_MODE = 0o755

export class PlacesInRust {
  /** What the last look has found. */
  private seen: Facts | undefined

  constructor(
    private readonly core: PageCore,
    private readonly own: FilesInRust,
    private readonly lists: ListsInRust,
    private readonly files: Patient,
  ) {}

  patient(work: () => number): Promise<number> {
    return this.files.patient(work)
  }
  /** Rust always acts for the page here. */
  actFor(): void {}
  makeDirs(path: string): number {
    return this.lists.now({ kind: Making.DIRECTORY, path })
  }
  /** `path` begins at the root. */
  stat(_from: number, path: string, isFollowed: boolean, into: Stat): number {
    this.seen = undefined
    const facts = this.own.look(path, { isFollowed })
    if (facts === undefined || typeof facts === "number") return this.core.sure(facts)
    const { stat } = facts
    if (!stat) return -Errno.NOENT
    this.seen = facts
    const { source, times, ...rest } = stat
    Object.assign(into, rest)
    into.source.set(source)
    into.times.set(times)
    return 0
  }
  /** What the last look has found there. */
  isImageFile(): boolean {
    return this.seen?.isOfImage ?? false
  }
  /** A new file, or other contents for one that nobody has written to. What somebody else has put there stays. */
  imageFile(path: string, source: Int32Array, size: number): number {
    const mode = PROGRAM_MODE
    return this.lists.now({ kind: Making.LATER, path, mode, source, size, isOfImage: true })
  }
  /** Of what the last look has found there. */
  unlink(_from: number, path: string): number {
    return this.own.unlinkSeen(path, this.seen!.stat!)
  }
}
