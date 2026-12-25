/** Programs whose files are in the folder. The kernel's loader reads them like those of the store, from a file that stays open. */
import { EACCES, EBADF, ETXTBSY, FT_FILE } from "../../abi/wire.ts"
import type { CombinedCalls } from "../../core.ts"
import type { Contents, ProgramsElsewhere } from "../../worker/program-file.ts"
import { type Seen, Type, typeOf } from "./computer.ts"
import { folderOf } from "./install.ts"
import { mayUse } from "./names.ts"
import type { OpenFiles } from "./open-files.ts"
import { type Found, NO_TICKET, Paths } from "./paths.ts"
import { May } from "./rights.ts"
import { handleFor, note } from "./rows.ts"

/**
 * Times of files are no finer than this on some file systems. So a file that was written more recently can get other contents and the
 * same times.
 */
const TIME_STEP_MS = 2000
const NS_PER_MS = 1_000_000n
const OF_KEY = ["dev", "ino", "size", "mtimeNs", "ctimeNs"] as const

/** Which file it is and which contents it has, as far as the computer says. */
const stampOf = (seen: Seen): string => OF_KEY.map((name) => seen[name]).join(":")
/** No file of the store has such a key, and a file with contents that may still change unseen shares it with nobody. */
function keyOf(seen: Seen): string {
  const isFresh = Date.now() - Number(seen.ctimeNs / NS_PER_MS) < TIME_STEP_MS
  return `folder:${stampOf(seen)}${isFresh ? `:${crypto.randomUUID()}` : ""}`
}

class ProgramOfFolder implements Contents {
  readonly key: string
  readonly size: number
  private readonly stamp: string
  constructor(
    private readonly calls: CombinedCalls,
    private readonly open: OpenFiles,
    private readonly ticket: number,
    /** The kernel's directory that stands for the folder. */
    private readonly directory: number,
    seen: Seen,
  ) {
    this.key = keyOf(seen)
    this.size = Number(seen.size)
    this.stamp = stampOf(seen)
  }
  read(into: Uint8Array, at: number): number {
    return this.withFile((file) => this.open.computer.read(file, into, at))
  }
  check(): number {
    return this.withFile((file) => {
      const now = this.open.computer.look(file)
      if (typeof now === "number") return now
      return stampOf(now) === this.stamp ? 0 : -ETXTBSY
    })
  }
  keep(slot: number): number {
    const { calls, directory, open } = this
    calls.letGoOfKept(slot)
    const from = (): number => this.withFile((file) => open.computer.openData(file))
    return open.open(from, false, (ticket) => {
      const { files, kernel } = calls
      files.begin()
      const handle = handleFor(calls, slot, directory)
      if (handle < 0) return files.abort(handle)
      const file = kernel.freeFile(slot)
      kernel.keepProgram(slot, file, handle)
      note(calls, file, { ticket, type: FT_FILE })
      return files.end()
    })
  }
  close(): void {
    this.open.close(this.ticket)
  }
  private withFile(work: (file: number) => number): number {
    const { open, ticket } = this
    return open.using(ticket, (row) => work(open.fileOf(row))) ?? -EBADF
  }
}

export function programsIn(calls: CombinedCalls): ProgramsElsewhere {
  const open = folderOf(calls.kernel)
  const { computer } = open
  const paths = new Paths(calls, open)

  function opened(found: Found): Contents | number {
    const { end, mounted, directory } = found
    if (typeOf(end.seen) !== Type.FILE || mounted.as.noexec) return -EACCES
    const errno = mayUse(computer, found, May.RUN)
    if (errno !== 0) return errno
    const ticket = open.openOwn(() => computer.openData(end.file))
    return ticket < 0 ? ticket : contentsOf(ticket, directory)
  }
  function contentsOf(ticket: number, directory: number): Contents | number {
    const seen = open.using(ticket, (row) => computer.look(open.fileOf(row))) ?? -EBADF
    if (typeof seen === "number") return seen
    return new ProgramOfFolder(calls, open, ticket, directory, seen)
  }
  return {
    find: (slot, path, look) =>
      paths.through<Contents | number>(slot, path, look, { follow: true, found: opened }),
    kept(row) {
      const ticket = paths.ticketOf(row)
      if (ticket === NO_TICKET) return undefined
      const { files, kernel } = calls
      return contentsOf(ticket, files.inoOf(kernel.handleOf(row)))
    },
  }
}
