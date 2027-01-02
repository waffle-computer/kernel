/** From the name of a program to its file, and to what is in there. */
import { checkImportSection } from "../../memory/declarations.ts"
import { SharedMemoryAdmissionError } from "../../memory/shared-memory-refusal.js"
import { checkImport } from "../abi/wanted.ts"
import { BLOCK, type ExecRequest } from "../abi/calls.ts"
import { HEAD_BYTES, interpreterArguments, interpreterOf } from "../abi/exec-request.ts"
import { EACCES, ELOOP, ENOENT, ENOEXEC, ENOTDIR } from "../abi/wire.ts"
import type { WorkerCalls } from "./task/binding.ts"
import { F, NONE, P } from "../tables/layout.ts"
import type { ProgramFacts } from "./task/program-facts.ts"
import type { Rounds, Task } from "./task/task.ts"
import { Unfinished } from "./task/unfinished.ts"
import { NO_ADAPTER } from "../late/adapted.ts"
import type { MemoryBudget } from "./instances/memory-budget.ts"
import type { KnownPrograms } from "./known-programs.ts"
import type { Program } from "./program.ts"
import {
  type Contents,
  isWasm,
  type OpenPrograms,
  ProgramFile,
  type ProgramsElsewhere,
  StoredContents,
} from "./program-file.ts"

/** How often one script may name another as its interpreter, as on Linux. */
const MAX_SCRIPTS = 5

/**
 * Before a caller gives up its instance, even when another Worker compiles the program. Answers 0, how many bytes of the file it
 * needs, or why the program can't run.
 */
export function checkImports(bytes: Uint8Array, size = bytes.length): number | Error {
  try {
    return checkImportSection(bytes, size, checkImport)
  } catch (error) {
    if (
      error instanceof WebAssembly.CompileError ||
      error instanceof SharedMemoryAdmissionError ||
      error instanceof TypeError
    )
      return error
    throw error
  }
}

/** Adoption checks imports too. A failure for lack of memory or another temporary cause says nothing. */
function checkedImports(program: Program): boolean | undefined {
  if (program.module) return true
  if (program.failure === ENOEXEC) return false
  return program.importsAllowed
}

/** What a call that starts a program has found out. When it has to wait it is made again, and goes on from here. */
export class Starting {
  /** What to start. A script puts its interpreter here. */
  request: ExecRequest
  /** Not for a program that is known without a look into its file. */
  file: ProgramFile | undefined
  /** While it waits for room for the program's memory. */
  rounds: Rounds | undefined
  private found: Program | undefined
  private isKeptBack = false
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
  /** This Worker keeps enough back for the program to begin here after all. */
  get canComeBack(): boolean {
    return this.isKeptBack
  }
  /** Notes whether it does. */
  keepsBack(isEnough: boolean): void {
    this.isKeptBack = isEnough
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

const NO_BYTES = new Uint8Array(0)
/** The programs in files of the store. */
interface ProgramStore extends OpenPrograms {
  /** What is at `path`, for a process that would start it. `BLOCK` while its name may still come, or a negative errno. */
  find(p: Task, path: string, by: Unfinished): ProgramFacts | number
  /** The same, and the Worker has the file open from then on. */
  open(p: Task, path: string, by: Unfinished): ProgramFacts | number
  /** 0 when the contents of the file are in the store. `BLOCK` while they come, or why they can't. */
  bring(handle: number, by: Unfinished): number
}

export function programsFor({ core }: Pick<WorkerCalls, "core">): ProgramStore {
  return {
    find: (p, path, by) => core.findProgram(p.slot, path, by),
    open: (p, path, by) => core.openProgram(p.slot, path, by),
    now: (slot, handle) => core.openedProgram(slot, handle),
    read: (slot, handle, into, at, by) => core.readProgram(slot, handle, into, at, by),
    bring: (handle, by) => core.readProgram(by.waiter, handle, NO_BYTES, 0, by),
    keep: (slot, handle) => core.keepProgram(slot, handle),
    close(slot, handle, by) {
      if (core.stillOpenBy(handle, by)) core.forgetProgram(slot, handle)
    },
  }
}

/**
 * Follows the names. Those in the store are followed here. For one that leaves it somebody else is asked, when there is such a one.
 */
export class ProgramFinder {
  private readonly files: ProgramStore

  /** `needsFile` tells whether another Worker will read a program from its file, although it is known here. */
  constructor(
    private readonly calls: WorkerCalls,
    private readonly programs: KnownPrograms,
    private readonly budget: MemoryBudget,
    private readonly elsewhere: ProgramsElsewhere | undefined,
    private readonly needsFile: (p: Task, program: Program) => boolean,
    /** Tells why a program can't run. */
    private readonly tell: (program: Program, why: Error) => void,
  ) {
    this.files = programsFor(calls)
  }

  /** 0 when it is certain which program is at the first name that can start. `BLOCK` until then, or why there is none. */
  find(p: Task, start: Starting): number {
    while (!start.program) {
      const errno = start.file ? this.examine(p, start, start.file) : this.follow(p, start)
      if (errno === BLOCK) return BLOCK
      const why = errno === 0 ? 0 : start.goOn(errno)
      if (why !== 0) return why
    }
    return 0
  }
  /** The file that `p` has open for its next program, or its process for the threads of the one that it runs. */
  openFor(p: Task, slot = p.slot): ProgramFile | undefined {
    const { kernel } = this.calls
    const file = kernel.proc(slot, P.Program) - 1
    if (file === NONE) return undefined
    const kept = this.elsewhere?.kept(file)
    if (typeof kept === "number") return undefined
    if (kept) return this.withoutAdapter(kept)
    const handle = kernel.fileWord(file, F.Target)
    const facts = handle === 0 ? 0 : this.files.now(p.slot, handle)
    return typeof facts === "number" ? undefined : this.stored(p, facts, new Unfinished(p.slot))
  }

  /** The program in a file that is open. */
  programIn({ contents, key }: ProgramFile): Program {
    const known = contents.pending ? this.knownNumber(contents.pending.facts) : NONE
    return known === NONE ? this.programs.in(key) : this.programs.of(known)
  }

  /** Follow the name to a file, and open that unless it is certain already what is in it. */
  private follow(p: Task, start: Starting): number {
    const { elsewhere } = this
    const path = start.request.executable
    if (!elsewhere) return this.followStored(p, start, path)
    const found = elsewhere.find(p.home, path, (next) => this.followStored(p, start, next))
    return typeof found === "number" ? found : start.opens(this.withoutAdapter(found))
  }
  private followStored(p: Task, start: Starting, path: string): number {
    const { files } = this
    const found = files.find(p, path, start.by)
    if (typeof found === "number") return found
    const program = this.knownIn(found)
    // Only its file tells another Worker which adapter it has.
    const isKnown = program && this.adapterOf(found) === NO_ADAPTER
    if (isKnown && !this.needsFile(p, program)) return start.finds(program)
    // The name may lead to another file by now. From here on only the one that is open counts.
    const opened = files.open(p, path, start.by)
    return typeof opened === "number" ? opened : start.opens(this.stored(p, opened, start.by))
  }
  /** Find out what is in the file that is open. A script names another one, which is next. */
  private examine(p: Task, start: Starting, file: ProgramFile): number {
    const { pending } = file.contents
    if (pending) return this.arrived(p, start, pending)
    const adapted = start.hasAdapter ? this.programs.in(file.key) : undefined
    if (adapted) {
      const allowed = checkedImports(adapted)
      if (allowed !== undefined)
        return file.contents.check() || (allowed ? start.finds(adapted) : -ENOEXEC)
    }
    const waiter = this.calls.caller ?? p
    const head = file.read(HEAD_BYTES, waiter)
    if (typeof head === "number") return head
    if (!isWasm(head)) return start.interpret(head)
    if (!adapted) return start.finds(this.programs.in(file.key))
    return this.checkFile(adapted, file, head, waiter) || start.finds(adapted)
  }
  /** An adapter belongs to this open file version. Read through the imports, leaving the code to the lane. */
  private checkFile(program: Program, file: ProgramFile, head: Uint8Array, waiter: Task): number {
    const { size } = file.contents
    let bytes = head
    for (;;) {
      const result = checkImports(bytes, size)
      if (typeof result !== "number" || result === 0)
        return file.contents.check() || this.settle(program, result)
      const more = file.read(Math.max(result, bytes.length * 2), waiter)
      if (typeof more === "number") return more
      if (more.length < result) return file.contents.check() || -ENOEXEC
      bytes = more
    }
  }
  /** Whether this program, of which all bytes are here, may start: 0 or `-ENOEXEC`. They are looked at once. */
  checkWhole(program: Program, bytes: Uint8Array): number {
    const allowed = checkedImports(program)
    if (allowed === undefined) return this.settle(program, checkImports(bytes))
    return allowed ? 0 : -ENOEXEC
  }
  /** Keeps what `checkImports` has found out about a program, and tells of a refusal. */
  private settle(program: Program, result: number | Error): number {
    program.importsAllowed = result === 0
    if (program.importsAllowed) return 0
    // For good. Else somebody could still compile it, only to refuse it and tell of it once more.
    program.failure = ENOEXEC
    if (typeof result !== "number") this.tell(program, result)
    return -ENOEXEC
  }
  /** Looks at the open file again, until its contents are there or its program is known. */
  private arrived(p: Task, start: Starting, contents: StoredContents): number {
    const now = contents.now()
    if (typeof now === "number") return now
    const known = this.knownNumber(now)
    if (known !== NONE) {
      const program = this.programs.of(known)
      if (!start.hasAdapter) return start.finds(program)
      return this.checkWhole(program, this.calls.image.bytesOf(known)) || start.finds(program)
    }
    if (now.source) return this.files.bring(now.handle, start.by)
    return start.opens(this.stored(p, now, start.by))
  }
  private stored({ slot }: Task, facts: ProgramFacts, by: Unfinished): ProgramFile {
    const contents = new StoredContents(this.files, slot, facts, by)
    return new ProgramFile(contents, this.adapterOf(facts), this.budget)
  }
  /** The page gives adapters only to files of the store. */
  private withoutAdapter(contents: Contents): ProgramFile {
    return new ProgramFile(contents, NO_ADAPTER, this.budget)
  }
  private adapterOf(file: ProgramFacts): number {
    return this.calls.image.adapted.of(file)
  }

  /** The program in a file, when that is certain without a look into it. */
  private knownIn(file: ProgramFacts): Program | undefined {
    const program = this.knownNumber(file)
    return program === NONE ? this.programs.settledIn(file.key) : this.programs.of(program)
  }
  /** A pending file can run if every Worker has its bytes or the page has sent its module. */
  private knownNumber({ source, size }: ProgramFacts): number {
    if (!source) return NONE
    const { image } = this.calls
    const own = image.find(source)
    return own === NONE ? image.vouched.compiledAt(source, size) : own
  }
}
