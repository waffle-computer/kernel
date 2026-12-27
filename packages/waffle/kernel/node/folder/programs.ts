/** Programs whose files are in the folder. The kernel's loader reads them like those of the store, from a file that stays open. */
import { EACCES, EBADF, ETXTBSY, FT_FILE } from "../../abi/wire.ts"
import type { CombinedCalls } from "../../core.ts"
import type { Contents, ProgramsElsewhere } from "../../worker/program-file.ts"
import { For, type Seen, Type, typeOf } from "./computer.ts"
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
const HALF = 32n

/**
 * What tells the contents that a file has when it is opened from others with the same date: any program can set the date, but not when
 * the file was changed. An open program keeps its mark. The other time also changes when the file gets another name or is deleted, and
 * then a program that runs has to find its contents again, for its next thread.
 */
function markFor({ ctimeNs }: Seen): number {
  const isFresh = Date.now() - Number(ctimeNs / NS_PER_MS) < TIME_STEP_MS
  const mark = isFresh
    ? crypto.getRandomValues(new Int32Array(1))[0]!
    : Number(BigInt.asIntN(32, ctimeNs ^ (ctimeNs >> HALF)))
  return mark || 1
}
/** Another one as soon as somebody writes to the file. */
const versionOf = ({ mtimeNs }: Seen, mark: number): bigint =>
  BigInt.asIntN(64, mtimeNs ^ (BigInt(mark) << HALF))

class ProgramOfFolder implements Contents {
  readonly key: string
  readonly version: bigint
  readonly size: number
  constructor(
    private readonly calls: CombinedCalls,
    private readonly open: OpenFiles,
    private readonly ticket: number,
    /** The kernel's directory that stands for the folder. */
    private readonly directory: number,
    private readonly seen: Seen,
    private readonly mark: number,
  ) {
    this.version = versionOf(seen, mark)
    this.key = this.keyAt(this.version)
    this.size = Number(seen.size)
  }
  /** No file of the store has such a key. */
  keyAt(version: bigint): string {
    const { dev, ino } = this.seen
    return `folder:${dev}:${ino}:${version}`
  }
  read(into: Uint8Array, at: number): number {
    return this.withFile((file) => this.open.computer.read(file, into, at))
  }
  check(): number {
    return this.withFile((file) => {
      const now = this.open.computer.look(file)
      if (typeof now === "number") return now
      return versionOf(now, this.mark) === this.version ? 0 : -ETXTBSY
    })
  }
  keep(slot: number): number {
    const { calls, directory, mark, open } = this
    calls.letGoOfKept(slot)
    const from = (): number => this.withFile((file) => open.computer.openData(file, For.READING))
    return open.open(from, this.seen, (ticket, number) => {
      open.using(ticket, (row) => open.mark(row, mark))
      const { files, kernel } = calls
      files.begin()
      const handle = handleFor(calls, slot, directory)
      if (handle < 0) return files.abort(handle)
      const file = kernel.freeFile(slot)
      kernel.keepProgram(slot, file, handle)
      note(calls, file, { ticket, type: FT_FILE, number })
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
    const ticket = open.openOwn(() => computer.openData(end.file, For.READING), end.seen)
    if (ticket < 0) return ticket
    const contents = contentsOf(ticket, directory)
    if (typeof contents === "number") open.close(ticket)
    return contents
  }
  function contentsOf(ticket: number, directory: number): Contents | number {
    const contents = open.using(ticket, (row) => {
      const seen = computer.look(open.fileOf(row))
      if (typeof seen === "number") return seen
      const mark = open.markOf(row) || markFor(seen)
      return new ProgramOfFolder(calls, open, ticket, directory, seen, mark)
    })
    return contents ?? -EBADF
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
