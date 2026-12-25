/**
 * From the name of a program to the file that it leads to, and to what is in there. Names in the store are followed here. For those
 * that leave it somebody else is asked, when there is such a one. A call that has to wait is made again, and `Starting` keeps what it
 * has found out by then.
 */
import { BLOCK } from "../abi/calls.ts"
import { HEAD_BYTES } from "../abi/exec-request.ts"
import {
  type CombinedCalls,
  F,
  NONE,
  P,
  type ProgramFacts,
  ProgramFiles,
  type Task,
  Unfinished,
} from "../core.ts"
import type { KnownPrograms } from "./known-programs.ts"
import type { MemoryBudget } from "./memory-budget.ts"
import type { Program } from "./program.ts"
import { isWasm, ProgramFile, type ProgramsElsewhere, StoredContents } from "./program-file.ts"
import type { Starting } from "./starting.ts"

export class ProgramFinder {
  private readonly files: ProgramFiles

  /** `needsFile` tells whether another Worker will read a program from its file, although it is known here. */
  constructor(
    private readonly calls: CombinedCalls,
    private readonly programs: KnownPrograms,
    private readonly budget: MemoryBudget,
    private readonly elsewhere: ProgramsElsewhere | undefined,
    private readonly needsFile: (p: Task, program: Program) => boolean,
  ) {
    this.files = new ProgramFiles(calls)
  }

  /** 0 when it is certain which program is at the first name that can start. `BLOCK` until then, or why there is none. */
  find(p: Task, start: Starting): number {
    // What follows needs no directory any more, and may keep the program's file in the same place.
    return this.calls.letGo(p, this.search(p, start))
  }
  /** The file that `p` has open for its next program, or its process for the threads of the one that it runs. */
  openFor(p: Task, slot = p.slot): ProgramFile | undefined {
    const { kernel } = this.calls
    const file = kernel.proc(slot, P.Program) - 1
    if (file === NONE) return undefined
    const kept = this.elsewhere?.kept(file)
    if (typeof kept === "number") return undefined
    if (kept) return new ProgramFile(kept, this.budget)
    const handle = kernel.fileWord(file, F.Target)
    const facts = handle === 0 ? 0 : this.files.now(p.slot, handle)
    return typeof facts === "number" ? undefined : this.stored(p, facts, new Unfinished(p.slot))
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
    return typeof found === "number" ? found : start.opens(new ProgramFile(found, this.budget))
  }
  private followStored(p: Task, start: Starting, path: string): number {
    const { files } = this
    const found = files.find(p, path, start.by)
    if (typeof found === "number") return found
    const program = this.knownIn(found)
    if (program && !this.needsFile(p, program)) return start.finds(program)
    // The name may lead to another file by now. From here on only the one that is open counts.
    const opened = files.open(p, path, start.by)
    return typeof opened === "number" ? opened : start.opens(this.stored(p, opened, start.by))
  }
  /** Find out what is in the file that is open. A script names another one, which is next. */
  private examine(p: Task, start: Starting, file: ProgramFile): number {
    const { pending } = file.contents
    if (pending) return this.arrived(p, start, pending)
    const head = file.read(HEAD_BYTES)
    if (typeof head === "number") return head
    if (!isWasm(head)) return start.interpret(head)
    return start.finds(this.programs.in(file.key))
  }
  /** Looks at the open file again, until its contents are there or it is one of the image. */
  private arrived(p: Task, start: Starting, contents: StoredContents): number {
    const now = contents.now()
    if (typeof now === "number") return now
    const known = this.inImage(now)
    if (known !== NONE) return start.finds(this.programs.of(known))
    if (now.source) return this.whole(p, now.row)
    return start.opens(this.stored(p, now, start.by))
  }
  private stored({ slot }: Task, facts: ProgramFacts, by: Unfinished): ProgramFile {
    return new ProgramFile(new StoredContents(this.files, slot, facts, by), this.budget)
  }

  /** The program in a file, when that is certain without a look into it. */
  private knownIn(file: ProgramFacts): Program | undefined {
    const program = this.inImage(file)
    return program === NONE ? this.programs.settledIn(file.key) : this.programs.of(program)
  }
  /** The program of the system image that is this file, or `NONE`. */
  private inImage({ source }: ProgramFacts): number {
    return source ? this.calls.image.find(source) : NONE
  }
  /** `BLOCK` while the contents of an open file are still to come. 0 when they are there. */
  private whole(p: Task, row: number): number {
    const { calls } = this
    const { files } = calls
    if (!files.isElsewhere(row)) return 0
    calls.mayWait(p)
    return files.waited(calls.bringContents(row))
  }
}
