/** Reading below a folder: a file as it was in one moment, and a directory page by page. */
import {
  FileType,
  OpenFlag,
  Errno as StoreErrno,
  type Stat as StoreStat,
  Time,
} from "../../../tables/files.ts"
import type { EntryVersion } from "../../types/rooted.ts"
import { failure, type Steps } from "../files/steps.ts"
import { type Folder, stale } from "./folder.ts"
import { OpenedFile, type OpenedParts, openIn, type OpenOrder } from "./opened.ts"
import { entryVersion } from "./versions.ts"

const TO_READ: OpenOrder = { flags: OpenFlag.READ, mustBeNew: false, follow: true, empty: false }
const TO_LIST: OpenOrder = { ...TO_READ, flags: OpenFlag.READ | OpenFlag.DIRECTORY }

const haveSameContents = (one: StoreStat, other: StoreStat): boolean =>
  one.times[Time.CONTENTS] === other.times[Time.CONTENTS] &&
  one.times[Time.CONTENTS + 1] === other.times[Time.CONTENTS + 1]

/**
 * The contents of a file as they were when it was opened. The store keeps no old ones, so reading fails with `ESTALE` once
 * they have changed.
 */
export class Revision {
  private constructor(
    private readonly file: OpenedFile,
    private readonly seen: StoreStat,
    readonly version: EntryVersion,
  ) {}

  static async open(parts: OpenedParts, folder: Folder, path: string): Promise<Revision> {
    const { handle, ...entry } = await openIn(folder, path, TO_READ)
    const file = new OpenedFile(parts, handle, path, OpenFlag.READ, false)
    try {
      await file.mustHaveContents()
      const seen = await file.stat()
      if (seen.type !== FileType.FILE) throw failure(StoreErrno.ISDIR, path)
      return new Revision(file, seen, entryVersion(seen, entry))
    } catch (error) {
      await file.close()
      throw error
    }
  }
  get size(): number {
    return this.seen.size
  }
  async read(into: Uint8Array, offset: bigint): Promise<number> {
    const count = await this.file.read(into, offset)
    // Whoever has changed them before or while they were read has done so by now.
    if (haveSameContents(this.seen, await this.file.stat())) return count
    throw stale("The file has other contents by now")
  }
  close(): Promise<void> {
    return this.file.close()
  }
}

export interface Listed {
  readonly name: string
  readonly ino: number
  readonly type: number
}
/** The names in a directory, which stays the same one whatever happens to its own name. */
export class Listing {
  private after = 0
  constructor(
    private readonly steps: Steps,
    private readonly handle: number,
    private readonly path: string,
  ) {}

  static async open(folder: Folder, path: string): Promise<Listing> {
    const { handle } = await openIn(folder, path, TO_LIST)
    return new Listing(folder.steps, handle, path)
  }
  /** At most so many of them, all of one step, and none at the end. */
  async next(most: number): Promise<Listed[]> {
    const { files } = this.steps
    let page: Listed[] = []
    let after = this.after
    await this.steps.step(this.path, () => {
      page = []
      return files.readdir(this.handle, this.after, (name, ino, type, cookie) => {
        if (page.length === most) return false
        after = cookie
        if (name !== "." && name !== "..") page.push({ name, ino, type })
        return true
      })
    })
    this.after = after
    return page
  }
  async close(): Promise<void> {
    await this.steps.step(this.path, () => this.steps.files.close(this.handle))
  }
}
