import type { Medium } from "./medium.ts"
import type { MountOptions } from "./volume-program.ts"

/** A healthy file on `medium`. `reads`: which of the first reads bring something, all others do. */
export function plainFile(medium: Medium, reads: readonly boolean[] = []): MountOptions["file"] {
  let count = 0
  return {
    read: (into, { at }) => {
      if (reads[count++] === false) throw new Error("the device does not give this")
      return medium.read(into, at)
    },
    write: (from, { at }) => {
      medium.write(from, at)
      return from.length
    },
    flush: () => medium.flush(),
    getSize: () => medium.size,
    truncate: (size) => medium.resize(size),
    close: () => {},
    isLost: false,
    isSiteKept: () => Promise.resolve(true),
    isCurrent: () => Promise.resolve(true),
    reopen: () => Promise.resolve(true),
  }
}
