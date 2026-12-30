/** Reads what lies on the way to a path in a tree on disk. */
import { FileType, ROOT_INO } from "../../kernel/tables/files.ts"
import type { Index } from "./index.ts"
import { linkBytes, readNames, type SavedEntry, typeOf } from "./saved-names.ts"

/** A name that somebody will look for. */
export interface Wanted {
  readonly path: string
  /** Also a link at the end leads on. One before the end always does. */
  readonly follows: boolean
}

/** As in the kernel. */
const LINKS_MOST = 40

/**
 * Fails where the disk doesn't have, or doesn't give, a node that the kernel reads on the way to one of these names. A name that isn't
 * there is no failure. All names of a folder come into memory together, each with its inode and what a link says. So each folder on the
 * way needs all of that. The tree has to be as the kernel will find it, with everything done that a start changes. Answers the folders,
 * and those that lead to others come first.
 */
export function readWays(index: Index, wanted: readonly Wanted[]): readonly number[] {
  const ways = new Ways(index)
  const encoder = new TextEncoder()
  for (const { path, follows } of wanted) ways.go(textOf(encoder.encode(path)), follows)
  return Array.from(ways.folders.keys())
}

class Ways {
  readonly folders = new Map<number, ReadonlyMap<string, SavedEntry>>()
  constructor(private readonly index: Index) {}

  go(path: string, follows: boolean): void {
    const steps = path.split("/")
    /** Where it is, and what is above that. */
    let way = [ROOT_INO]
    let links = 0
    while (steps.length > 0) {
      const step = steps.shift()!
      if (step === "" || step === ".") continue
      if (step === "..") {
        way = way.slice(0, Math.max(1, way.length - 1))
        continue
      }
      const entry = this.namesOf(way.at(-1)!).get(step)
      if (!entry) return
      const type = typeOf(entry.inode)
      if (type === FileType.DIR) {
        way.push(entry.file)
        continue
      }
      const isEnd = steps.length === 0 && !follows
      if (type !== FileType.LINK || isEnd || ++links > LINKS_MOST) return
      const { buffer, byteOffset } = entry.text
      const target = textOf(new Uint8Array(buffer, byteOffset, linkBytes(entry.inode)))
      if (target.startsWith("/")) way = [ROOT_INO]
      steps.unshift(...target.split("/"))
    }
  }

  private namesOf(folder: number): ReadonlyMap<string, SavedEntry> {
    const known = this.folders.get(folder)
    if (known) return known
    const names = new Map(
      readNames(this.index, folder).map((entry) => {
        const { buffer, byteOffset } = entry.name
        return [textOf(new Uint8Array(buffer, byteOffset, entry.length)), entry]
      }),
    )
    this.folders.set(folder, names)
    return names
  }
}
/** One character for each byte, so that two names are never the same text. Names needn't be UTF-8. */
const textOf = (bytes: Uint8Array): string => new TextDecoder("latin1").decode(bytes)
