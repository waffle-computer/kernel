/** The programs that a Worker has met: those with a number, which all Workers know, and those that are only in files. */
import { NONE } from "../tables/layout.ts"
import type { SystemImage } from "../late/system-image.ts"
import { Program } from "./program.ts"

/** Programs in files that users made, which a Worker keeps compiled. */
const MOST_IN_FILES = 32

export class KnownPrograms {
  /** Those of the system image and those that the page vouches for, by number. */
  private readonly numbered = new Map<number, Program>()
  /** Those in files that users made, by the file and its version. The newest is last. */
  private readonly inFiles = new Map<string, Program>()

  constructor(private readonly image: SystemImage) {}

  /** Undefined when nobody has asked this Worker for it yet. */
  get(id: number): Program | undefined {
    return this.numbered.get(id)
  }
  of(id: number): Program {
    let program = this.numbered.get(id)
    if (!program) this.numbered.set(id, (program = new Program(this.image.nameOf(id), id)))
    return program
  }
  in(key: string): Program {
    const known = this.inFiles.get(key)
    if (known) return this.reviewed(known).toRun
    // Leave the new entry for the caller to start its work, even when all the older ones are busy.
    this.trim(MOST_IN_FILES - 1)
    const program = new Program(key, NONE)
    this.inFiles.set(key, program)
    return program
  }
  /** Work ended or was cancelled. A file can now be dropped even if nobody asks for another one. */
  endWork(program: Program): void {
    program.work = undefined
    this.trim(MOST_IN_FILES)
  }
  private trim(limit: number): void {
    if (this.inFiles.size <= limit) return
    for (const [key, program] of this.inFiles) {
      if (program.work) continue
      this.inFiles.delete(key)
      if (this.inFiles.size <= limit) return
    }
  }
  /** One in a file, when it is compiled or can never be. */
  settledIn(key: string): Program | undefined {
    const program = this.inFiles.has(key) ? this.in(key) : undefined
    return program?.module || program?.failure ? program : undefined
  }
  /**
   * A stranger that was refused may be one of those by now that the page vouches for. A saved workspace can have a copy of a program
   * that the page installs later. That changes nothing for one with imports that no program may have.
   */
  private reviewed(program: Program): Program {
    if (program.importsAllowed === false) return program
    if (program.failure && this.image.vouched.count > program.vouched) program.failure = 0
    return program
  }
}
