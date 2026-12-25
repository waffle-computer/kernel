/**
 * From the name of a program to the file that it leads to, and to what is in there. Names in the store are followed here. For those
 * that leave it somebody else is asked, when there is such a one. A call that has to wait is made again, and `Starting` keeps what it
 * has found out by then.
 */
import { BLOCK } from "../abi/calls.ts"
import { HEAD_BYTES } from "../abi/exec-request.ts"
import { EACCES } from "../abi/wire.ts"
import {
  type CombinedCalls,
  F,
  type Files,
  FileType,
  newStat,
  NONE,
  OpenFlag,
  P,
  ROOT_INO,
  type StoreStat as Stat,
  type Task,
} from "../core.ts"
import type { KnownPrograms } from "./known-programs.ts"
import type { MemoryBudget } from "./memory-budget.ts"
import type { Program } from "./program.ts"
import {
  isWasm,
  keyOf,
  type Pending,
  ProgramFile,
  type ProgramsElsewhere,
  StoredContents,
} from "./program-file.ts"
import type { Starting } from "./starting.ts"

const SLASH = 47

export class ProgramFinder {
  private readonly files: Files
  private readonly stat = newStat()

  /** `needsFile` tells whether another Worker will read a program from its file, although it is known here. */
  constructor(
    private readonly calls: CombinedCalls,
    private readonly programs: KnownPrograms,
    private readonly budget: MemoryBudget,
    private readonly elsewhere: ProgramsElsewhere | undefined,
    private readonly needsFile: (p: Task, program: Program) => boolean,
  ) {
    this.files = calls.files
  }

  /** 0 when it is certain which program is at the first name that can start. `BLOCK` until then, or why there is none. */
  find(p: Task, start: Starting): number {
    // What follows needs no directory any more, and may keep the program's file in the same place.
    return this.calls.letGo(p, this.search(p, start))
  }
  /** The file that `slot` has open for its next program. */
  openFor(slot: number): ProgramFile | undefined {
    const { files, stat } = this
    const { kernel } = this.calls
    const file = kernel.proc(slot, P.Program) - 1
    if (file === NONE) return undefined
    const kept = this.elsewhere?.kept(file)
    if (typeof kept === "number") return undefined
    if (kept) return new ProgramFile(kept, this.budget)
    const handle = kernel.fileWord(file, F.Target)
    const isOpen = handle !== 0 && files.fstat(handle, stat) === 0
    return isOpen ? this.stored(handle) : undefined
  }

  private search(p: Task, start: Starting): number {
    while (!start.program) {
      const errno = start.file ? this.examine(p, start, start.file) : this.follow(p, start)
      if (errno === BLOCK) return BLOCK
      const why = errno === 0 ? 0 : start.goOn(errno)
      if (why !== 0) return why
    }
    return 0
  }
  /** Follow the name to a file, and open that unless it is certain already what is in it. */
  private follow(p: Task, start: Starting): number {
    const { elsewhere } = this
    const path = start.request.executable
    if (!elsewhere) return this.followStored(p, start, path)
    const found = elsewhere.find(p.home, path, (next) => this.followStored(p, start, next))
    if (typeof found === "number") return found
    start.opens(new ProgramFile(found, this.budget))
    return 0
  }
  private followStored(p: Task, start: Starting, path: string): number {
    const { calls, files, stat } = this
    const errno = this.lookUp(p, path)
    if (errno < 0) return errno
    if (!files.mayRun(stat)) return -EACCES
    const program = this.knownIn(stat)
    if (program && !this.needsFile(p, program)) return start.finds(program)
    calls.mayWait(p)
    // Whoever may execute it needs no right to read it.
    const handle = files.waited(files.open(this.dirOf(p, path), path, OpenFlag.PATH, 0))
    if (handle < 0) return handle
    // The name may lead to another file by now. From here on only the one that is open counts.
    files.fstat(handle, stat)
    start.opens(this.stored(handle))
    return files.mayRun(stat) ? 0 : -EACCES
  }
  /** Find out what is in the file that is open. A script names another one, which is next. */
  private examine(p: Task, start: Starting, file: ProgramFile): number {
    const { pending } = file.contents
    if (pending) return this.arrived(p, start, pending)
    const { slot } = this.calls.caller ?? p
    const head = file.read(HEAD_BYTES, slot)
    if (typeof head === "number") return head
    if (!isWasm(head)) return start.interpret(head)
    return start.finds(this.programs.in(file.key))
  }
  /** Looks at the open file again, until its contents are there or it is one of the image. */
  private arrived(p: Task, start: Starting, { handle, row }: Pending): number {
    const { files, stat } = this
    files.fstat(handle, stat)
    const known = this.inImage(stat)
    if (known !== NONE) return start.finds(this.programs.of(known))
    if (stat.aux !== 0) return this.whole(p, row)
    start.opens(this.stored(handle))
    return 0
  }
  /** The open file that `this.stat` is about. */
  private stored(handle: number): ProgramFile {
    return new ProgramFile(new StoredContents(this.calls, handle, this.stat), this.budget)
  }

  /** The program in the file that `stat` describes, when that is certain without a look into it. */
  private knownIn(stat: Stat): Program | undefined {
    const program = this.inImage(stat)
    return program === NONE ? this.programs.settledIn(keyOf(stat)) : this.programs.of(program)
  }
  /** The program of the system image that is this file, or `NONE`. */
  private inImage({ type, aux, source }: Stat): number {
    return type === FileType.FILE && aux !== 0 ? this.calls.image.find(source) : NONE
  }

  /** The file at `path`, in `this.stat`. `BLOCK` while its name may still come. */
  private lookUp(p: Task, path: string): number {
    const { calls, files } = this
    calls.mayWait(p)
    return files.waited(files.stat(this.dirOf(p, path), path, true, this.stat))
  }
  /** `BLOCK` while the contents of an open file are still to come. 0 when they are there. */
  private whole(p: Task, row: number): number {
    const { calls, files } = this
    if (!files.isElsewhere(row)) return 0
    calls.mayWait(p)
    return files.waited(calls.bringContents(row))
  }
  private dirOf(p: Task, path: string): number {
    this.calls.actFor(p.home)
    if (path.charCodeAt(0) === SLASH) return ROOT_INO
    return this.calls.cwd(p)
  }
}
