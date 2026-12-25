/** The programs that a Worker has met: those with a number, which all Workers know, and those that are only in files. */
import { NONE } from "../core.ts"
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
    const program = new Program(key, NONE)
    this.inFiles.set(key, program)
    const [oldest] = this.inFiles
    if (oldest && this.inFiles.size > MOST_IN_FILES && isSettled(oldest[1]))
      this.inFiles.delete(oldest[0])
    return program
  }
  /** One in a file, when it is compiled or can never be. */
  settledIn(key: string): Program | undefined {
    const program = this.inFiles.has(key) ? this.in(key) : undefined
    return program?.module || program?.failure ? program : undefined
  }
  /** A stranger that was refused may be one of those by now that the page vouches for. A saved workspace can have a copy of a program that the page installs later. */
  private reviewed(program: Program): Program {
    if (program.failure && this.image.vouched.count > program.vouched) program.failure = 0
    return program
  }
}
/** Nothing is under way for it. */
const isSettled = ({ work }: Program): boolean => work === undefined
