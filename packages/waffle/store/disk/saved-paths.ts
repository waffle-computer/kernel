/** Follows paths in the tree of a volume, as programs follow them in the tables once its names are there. */
import { FileType, ROOT_INO } from "../../kernel/core.ts"
import type { Index } from "./index.ts"
import { linkBytes, namesIn, type SavedEntry, typeOf } from "./saved-names.ts"

/** So many links lead on from one path, as for programs. */
const MOST_LINKS = 40

export class SavedPaths {
  /** The directories on the way so far, with their names. Those that lead to others come first. */
  readonly directories = new Map<number, ReadonlyMap<string, SavedEntry>>()
  constructor(private readonly index: Index) {}

  /**
   * Follows a path from the top directory, and a link at its end only if asked to. False when the disk doesn't have what was written in
   * a directory on the way. A path that leads nowhere is fine.
   */
  follow(path: string, followsLast: boolean): boolean {
    const names = path.split("/")
    /** Where it is, and what is above that. */
    let way = [ROOT_INO]
    let links = 0
    while (names.length > 0) {
      const name = names.shift()!
      if (name === "" || name === ".") continue
      if (name === "..") {
        way = way.slice(0, Math.max(1, way.length - 1))
        continue
      }
      const directory = this.namesOf(way.at(-1)!)
      if (!directory) return false
      const entry = directory.get(name)
      if (!entry) return true
      const type = typeOf(entry.inode)
      if (type === FileType.DIR) way.push(entry.file)
      if (type === FileType.DIR) continue
      const isFollowed = names.length > 0 || followsLast
      if (type !== FileType.LINK || !isFollowed || ++links > MOST_LINKS) return true
      const target = textOf(entry.text, linkBytes(entry.inode))
      if (target.startsWith("/")) way = [ROOT_INO]
      names.unshift(...target.split("/"))
    }
    return true
  }
  /** Undefined when they can't be read. */
  private namesOf(directory: number): ReadonlyMap<string, SavedEntry> | undefined {
    const known = this.directories.get(directory)
    if (known) return known
    const entries = namesIn(this.index, directory)
    if (!entries) return undefined
    const names = new Map(entries.map((entry) => [textOf(entry.name, entry.length), entry]))
    this.directories.set(directory, names)
    return names
  }
}
/** These bytes as text. What isn't text is no name that anybody looks for here. */
const textOf = (words: Int32Array, bytes: number): string =>
  new TextDecoder().decode(new Uint8Array(words.buffer, words.byteOffset, bytes))
