import type { Medium } from "./medium.ts"
import type { MountOptions } from "./volume-program.ts"

/** A healthy file on `medium`. */
export function plainFile(medium: Medium): MountOptions["file"] {
  return {
    read: (into, { at }) => medium.read(into, at),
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
