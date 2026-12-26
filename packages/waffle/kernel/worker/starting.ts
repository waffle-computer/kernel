/** What a call that starts a program has found out. When it has to wait it is made again, and goes on from here. */
import type { ExecRequest } from "../abi/calls.ts"
import { interpreterArguments, interpreterOf } from "../abi/exec-request.ts"
import { EACCES, ELOOP, ENOENT, ENOEXEC, ENOTDIR } from "../abi/wire.ts"
import type { Rounds, Unfinished } from "../core.ts"
import { NO_ADAPTER } from "../late/adapted.ts"
import type { Program } from "./program.ts"
import type { ProgramFile } from "./program-file.ts"

/** How often one script may name another as its interpreter, as on Linux. */
const MAX_SCRIPTS = 5

export class Starting {
  /** What to start. A script puts its interpreter here. */
  request: ExecRequest
  /** Not for a program that is known without a look into its file. */
  file: ProgramFile | undefined
  /** While it waits for room for the program's memory. */
  rounds: Rounds | undefined
  private found: Program | undefined
  /** Which of the names it is at. */
  private at = 0
  /** How many scripts were on the way from there. */
  private scripts = 0
  /** A file at one of the names may not run. */
  private isDenied = false

  /** `asked` is what the program has asked for. If a signal handler leaves the call, the next one has another request. */
  constructor(
    readonly asked: ExecRequest,
    private readonly names: readonly string[],
    /** For what it waits. */
    readonly by: Unfinished,
  ) {
    this.request = this.named()
  }
  /** The name that it is started by. */
  get name(): string {
    return this.names[this.at]!
  }
  /** What it starts brings JavaScript along. Then it runs in a Worker of its own, and only the open file says so. */
  get hasAdapter(): boolean {
    return this.file !== undefined && this.file.adapter !== NO_ADAPTER
  }
  private named(): ExecRequest {
    const { argv, environ } = this.asked
    return { executable: this.name, argv, environ }
  }
  /** From here on only this file counts, and not what the name leads to. Always answers 0. */
  opens(file: ProgramFile): number {
    this.file = file
    return 0
  }
  /** It is certain what is in the file. Always answers 0. */
  finds(program: Program): number {
    this.found = program
    return 0
  }
  /** What to start, once that is certain. While it is compiled it can turn out to be a copy of another one. */
  get program(): Program | undefined {
    return this.found?.toRun
  }
  /** Goes on with the interpreter that a script names in `head`. Answers 0, or why it can't. */
  interpret(head: Uint8Array): number {
    const { executable, argv, environ } = this.request
    const names = interpreterOf(head)
    if (!names) return -ENOEXEC
    if (this.scripts === MAX_SCRIPTS) return -ELOOP
    this.scripts++
    this.turnTo({
      executable: names[0]!,
      argv: interpreterArguments(names.concat(executable), argv),
      environ,
    })
    return 0
  }
  /**
   * Goes on with the next name, when what is at this one can't start because of `errno`. Answers 0, or why nothing starts. As
   * in Linux's C libraries, files that are missing or may not run are passed over, and one that may not run counts more than
   * what the last name lacks.
   */
  goOn(errno: number): number {
    if (errno === -EACCES) this.isDenied = true
    else if (errno !== -ENOENT && errno !== -ENOTDIR) return errno
    if (this.at + 1 === this.names.length) return this.isDenied ? -EACCES : errno
    this.at++
    this.scripts = 0
    this.turnTo(this.named())
    return 0
  }
  private turnTo(request: ExecRequest): void {
    this.close()
    this.request = request
  }
  close(): void {
    this.file?.close()
    this.file = undefined
  }
}
