/** From the name of a program to its file, and to what is in there. */
import { BLOCK, type ExecRequest } from "../abi/calls.ts"
import { HEAD_BYTES, interpreterArguments, interpreterOf } from "../abi/exec-request.ts"
import { EACCES, ELOOP, ENOENT, ENOEXEC, ENOTDIR } from "../abi/wire.ts"
import type { WorkerCalls } from "./task/binding.ts"
import { ProgramFiles } from "../core.ts"
import { F, NONE, P } from "../tables/layout.ts"
import type { ProgramFacts } from "./task/program-facts.ts"
import type { Rounds, Task } from "./task/task.ts"
import { Unfinished } from "./task/unfinished.ts"
import { NO_ADAPTER } from "../late/adapted.ts"
import type { MemoryBudget } from "./instances/memory-budget.ts"
import type { KnownPrograms } from "./known-programs.ts"
import { Program } from "./program.ts"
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

/** What a call that starts a program has found out. When it has to wait it is made again, and goes on from here. */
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

const NO_BYTES = new Uint8Array(0)
type ProgramStore = OpenPrograms & Pick<ProgramFiles, "find" | "open" | "bring">

/** A Worker chooses once. A missing answer halfway through a start cannot reopen a file by name. */
export function programsFor(calls: WorkerCalls): ProgramStore {
  const { core } = calls.kernel
  if (!core) {
    if ("fast" in calls) return new ProgramFiles(calls)
    throw new Error("missing program core")
  }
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
  ) {
    this.files = programsFor(calls)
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
    if (kept) return this.withoutAdapter(kept)
    const handle = kernel.fileWord(file, F.Target)
    const facts = handle === 0 ? 0 : this.files.now(p.slot, handle)
    return typeof facts === "number" ? undefined : this.stored(p, facts, new Unfinished(p.slot))
  }

  /** The program in a file that is open. */
  programIn({ contents, key }: ProgramFile): Program {
    const known = contents.pending ? this.inImage(contents.pending.facts) : NONE
    return known === NONE ? this.programs.in(key) : this.programs.of(known)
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
    const head = file.read(HEAD_BYTES, this.calls.caller ?? p)
    if (typeof head === "number") return head
    if (!isWasm(head)) return start.interpret(head)
    // The Worker that answers lanes compiles it, and gets its file. So it has no number here, whatever it is.
    if (start.hasAdapter) return start.finds(new Program(file.key, NONE))
    return start.finds(this.programs.in(file.key))
  }
  /** Looks at the open file again, until its contents are there or it is one of the image. */
  private arrived(p: Task, start: Starting, contents: StoredContents): number {
    const now = contents.now()
    if (typeof now === "number") return now
    const known = this.inImage(now)
    if (known !== NONE)
      return start.finds(
        start.hasAdapter ? new Program(contents.key, NONE) : this.programs.of(known),
      )
    if (now.source) return this.files.bring(now.handle, start.by) ?? this.whole(p, now.row)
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
    if (!("fast" in calls)) throw new Error("missing program contents")
    const { files } = calls
    if (!files.isElsewhere(row)) return 0
    calls.mayWait(p)
    return files.waited(calls.bringContents(row))
  }
}
