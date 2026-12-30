/** What the folder asks of the core in TypeScript. */
import { ENOENT, ENOTSUP, FT_DIR, FT_FILE } from "../../../abi/wire.ts"
import { type CombinedCalls, FROM_ELSEWHERE } from "../../../core.ts"
import { F, FD_CLOEXEC, P } from "../../../tables/layout.ts"
import { FileSystem } from "../../../abi/file-calls.ts"
import { OUTSIDE } from "../../../tables/files.ts"
import { NO_TICKET } from "../../../core/shared-numbers.ts"
import { Arrived, type Core, type Held, type Reserved, type Wanted, type Where } from "../core.ts"
import { handleFor, handleOf, KIND, note, noteNumber, typeIn } from "./rows.ts"

type Place = Pick<Where, "slot" | "directory">

export class CoreInTypeScript implements Core {
  constructor(private readonly calls: CombinedCalls) {}

  follow<Result>(slot: number, ask: () => Result | number): Result | Arrived | number {
    const { outside } = this.calls.files.paths
    outside.directory = 0
    const result = ask()
    // Whole calls hide the first answer from programs.
    const isOutside = result === OUTSIDE || result === -ENOTSUP
    return outside.directory !== 0 && isOutside ? this.arrived(slot) : result
  }
  private arrived(slot: number): Arrived | number {
    const { directory, from, rest } = this.calls.files.paths.outside
    const where = this.whereIn(slot, directory)
    if (from === FROM_ELSEWHERE) return new Arrived(where, NO_TICKET, rest)
    // Another thread may have closed it by now. Without its ticket the path would seem to begin at the folder itself.
    const ticket = this.ticketOf(from)
    return ticket === NO_TICKET ? -ENOENT : new Arrived(where, ticket, rest)
  }
  whereIn(slot: number, directory: number): Where {
    const { files, kernel } = this.calls
    return {
      slot,
      caller: { uid: kernel.proc(slot, P.Uid), gid: kernel.proc(slot, P.Gid) },
      umask: kernel.proc(slot, P.Umask),
      directory,
      device: FileSystem.FILES + files.volumeOf(directory),
    }
  }
  pathOf({ directory }: Place): string | number {
    return this.calls.files.pathOf(directory)
  }

  reserve({ slot, directory }: Place, ticket: number, wanted: Wanted): Reserved | number {
    const { files, kernel } = this.calls
    files.begin()
    const handle = handleFor(this.calls, slot, directory)
    if (handle < 0) return files.abort(handle)
    const file = kernel.newFile(KIND, handle, wanted.flags, slot)
    note(this.calls, file, { ticket, type: wanted.type })
    const fd = kernel.bind(slot, 0, file, wanted.closesWithExec ? FD_CLOEXEC : 0)
    if (fd < 0) return files.abort(fd)
    files.end()
    return { fd, file }
  }
  opened(_: number, file: number, ticket: number, number: number): void {
    noteNumber(this.calls, file, ticket, number)
  }
  takeBack(slot: number, fd: number, ticket: number): void {
    const { kernel } = this.calls
    // It looks and closes in one change. Another thread would have time to close the descriptor in between.
    kernel.update(() => {
      if (this.ticketOf(kernel.file(slot, fd)) === ticket) kernel.closeLocked(slot, fd)
    })
  }
  workIn({ slot, directory }: Place, ticket: number): number {
    const { files, kernel } = this.calls
    files.begin()
    const handle = handleFor(this.calls, slot, directory)
    if (handle < 0) return files.abort(handle)
    const file = kernel.freeFile(slot)
    kernel.workIn(slot, file, handle)
    note(this.calls, file, { ticket, type: FT_DIR })
    return files.end()
  }
  keep({ slot, directory }: Place, ticket: number): number {
    const { calls } = this
    const { files, kernel } = calls
    calls.letGoOfKept(slot)
    files.begin()
    const handle = handleFor(calls, slot, directory)
    if (handle < 0) return files.abort(handle)
    const file = kernel.freeFile(slot)
    kernel.keepProgram(slot, file, handle)
    note(calls, file, { ticket, type: FT_FILE })
    return files.end()
  }

  /** What the kernel has noted for a file of the folder. For all others, and for the errno of a call that wanted one, `NO_TICKET`. */
  ticketOf(file: number): number {
    const { kernel } = this.calls
    if (file < 0 || kernel.fileWord(file, F.Kind) !== KIND) return NO_TICKET
    return kernel.fileWord(file, F.Aux)
  }
  /** The file in this row, when it is one of the folder. */
  heldAt(file: number): Held | undefined {
    const { kernel } = this.calls
    const ticket = this.ticketOf(file)
    if (ticket === NO_TICKET) return undefined
    return { ticket, type: typeIn(kernel, file), flags: kernel.fileWord(file, F.Flags) }
  }
  heldIn(file: number): (Held & Pick<Where, "directory">) | undefined {
    const held = this.heldAt(file)
    return held && { ...held, directory: this.directoryOf(file) }
  }
  /** The kernel's directory that stands for the folder of this file. */
  directoryOf(file: number): number {
    return this.calls.files.inoOf(handleOf(this.calls.kernel, file))
  }
}
