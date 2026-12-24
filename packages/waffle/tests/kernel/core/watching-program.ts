/** A program that watches files with `inotify`. */
import { Event, EVENT_BYTES } from "../../../kernel/core-ts/terminals/kernel/watches.ts"
import { EventProgram } from "./eventful-program.ts"
import { BUFFER, FS, PATH } from "./program.ts"

const UNTOUCHED = 0x7e

export class WatchProgram extends EventProgram {
  inotify(flags = 0): number | undefined {
    return this.call(FS, "inotify_init1", flags)
  }
  /** The number of the watch, or a negative errno. */
  observe(fd: number, path: string, mask: number): number | undefined {
    return this.call(FS, "inotify_add_watch", fd, PATH, this.putPath(path), mask)
  }
  /** The same with a path that is somewhere else. */
  observeAt(fd: number, at: number, bytes: number, mask: number): number | undefined {
    return this.call(FS, "inotify_add_watch", fd, at, bytes, mask)
  }
  forget(fd: number, number: number): number | undefined {
    return this.call(FS, "inotify_rm_watch", fd, number)
  }
  /** Reads records into this much room, and shows each as watch, change and name, and the pair of a move. */
  news(fd: number, room = 4096): string | number | undefined {
    this.fill(UNTOUCHED, room)
    this.list([BUFFER, room])
    const errno = this.read(fd)
    return errno === 0 ? this.records().join(", ") : errno
  }
  /** What the last read has brought. */
  records(): string[] {
    const { bytes, moved, view } = this
    const shown: string[] = []
    for (let at = BUFFER; at < BUFFER + moved!;) {
      const word = (event: Event): number => view.getInt32(at + event * 4, true)
      const name = bytes.subarray(at + EVENT_BYTES, at + EVENT_BYTES + word(Event.NameBytes))
      const end = name.indexOf(0)
      if (name.subarray(end).some((byte) => byte !== 0) || (name.length > 0 && end < 0))
        shown.push("a name without an end")
      const change = (word(Event.Mask) >>> 0).toString(16)
      const text =
        name.length > 0 ? ` ${Buffer.from(name.subarray(0, end)).toString("latin1")}` : ""
      const pair = word(Event.Pair) === 0 ? "" : ` #${word(Event.Pair)}`
      shown.push(`${word(Event.Number)}:${change}${text}${pair}`)
      at += EVENT_BYTES + name.length
    }
    return shown
  }
}
