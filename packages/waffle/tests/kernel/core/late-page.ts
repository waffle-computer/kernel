/** A page that brings names and contents of files when a program first wants them, as the test tells it to. */
import { SignalMode } from "../../../kernel/abi/wire.ts"
import { endProcess } from "../processes.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import { Making } from "../../../kernel/core/making.ts"
import { PageFileRows } from "../../../kernel/core/page-file-rows.ts"
import { Answer } from "../../../kernel/core/shared-numbers.ts"
import { FIRST_PROCESS_LOAD } from "../../../kernel/tables/memory.ts"
import { AskField, fileAt, LoadField, Head } from "../../../kernel/tables/store.ts"
import { SOURCE_WORDS, type Stat as StoreStat } from "../../../kernel/tables/files.ts"
import { P, THREAD_OVER } from "../../../kernel/tables/layout.ts"
import type { Question } from "../../../kernel/worker/task/questions.ts"
import { NO_PROGRAM, NO_THREAD, Unfinished } from "../../../kernel/worker/task/unfinished.ts"
import { AT_CWD, newWorker, OTHER, type World } from "../world.ts"
import type { Findings } from "./findings.ts"
import { OwnPage } from "./own-page.ts"
import { Asleep, Program } from "./program.ts"
import { thread } from "./relatives.ts"

/** Where the page brings names. */
export const FOLDER = "/open/net"
export const NAME = "brought"
export const PATH = `${FOLDER}/${NAME}`
/** Another directory whose names the page brings, in a volume of its own. */
export const VOLUME = "/open/volume"
/** Where a program goes while its call waits. Its names are all here. */
export const ELSEWHERE = "/open/elsewhere"
export const CONTENTS = new Uint8Array(3).fill(7)
/** No signal that asks the program to end. */
export const USR1 = 10
/** What a program's dispatcher answers after a handler. */
export const RAN = 1

/** No call here waits so often. */
const MOST_WAITS = 100

/** How another thread leaves the directory in which a path of the first one begins. */
export enum Way {
  LEAVES = "goes elsewhere",
  ENDS = "goes elsewhere and ends",
  REUSES = "gives its number to another one",
}

/**
 * Another Worker puts these contents into the file with this row, as the one does that has them. It takes as many steps as that needs,
 * and the file has to be left with contents of its own.
 */
export function filledBy(worker: World, row: number, source: Int32Array, bytes: Uint8Array): void {
  const { kernel } = worker
  const rows = new PageFileRows(kernel)
  const by = new Unfinished(NO_THREAD)
  by.filling = { row, file: rows.identityOf(row), program: NO_PROGRAM, first: 0 }
  const errno = (kernel.core as RustCore).bring(by, { bytes, source })
  if (errno !== 0) throw new Error(`it cannot be filled: ${errno}`)
  if (rows.sourceSlot(row) !== 0) throw new Error("the file still waits for its contents")
}

/** A page that brings names into one folder, and the program that wants them. */
export class Page {
  readonly h = new Hand(false)
  readonly program = new Program(this.h)
  readonly questions: Question[] = []
  /** What it does when the program sleeps. */
  act: (question: Question) => void = () => {}
  waits = 0
  /** Another Worker. */
  readonly own: World
  /** The page's files, with the process that the page has for its calls. */
  readonly page: OwnPage
  constructor() {
    const { kernel, at, tasks } = this.h.world
    this.own = newWorker(kernel.memory, at, OTHER, tasks)
    this.own.root.awaitNames(FOLDER)
    this.page = new OwnPage(this.h.world)
    this.hears((question) => this.questions.push(question))
    this.program.onPark = () => {
      if (++this.waits > MOST_WAITS) throw new Error("it asks the page for ever")
      this.act(this.questions.at(-1)!)
      if (kernel.proc(this.h.task.slot, P.Wake) === kernel.parkedAt) throw new Asleep("it waits")
    }
  }
  hears(tell: ((question: Question) => void) | undefined): void {
    this.h.world.files.questions.tell = tell
  }
  /** The file is there from now on. */
  put(name = NAME): void {
    this.own.root.mkdir(`${FOLDER}/${name}`)
  }
  take(name = NAME): void {
    this.own.root.rmdir(`${FOLDER}/${name}`)
  }
  /** The same as a file. */
  putFile(): void {
    this.promise()
    const { source, row } = this.look(PATH)
    this.fill({ ino: row, source })
  }
  look(path: string): StoreStat {
    return this.page.factsOf(path)
  }
  /** Only what the file is like is there, and its contents come when somebody wants them. */
  promise(): void {
    const source = new Int32Array(SOURCE_WORDS).fill(7)
    this.own.make([{ kind: Making.LATER, path: PATH, mode: 0o666, size: CONTENTS.length, source }])
  }
  fill({ ino, source }: Pick<Question, "ino" | "source">): void {
    const { files } = this.page
    const errno = files.fillContents(ino, source!, CONTENTS)
    if (errno !== 0) throw new Error(`it cannot be filled: ${errno}`)
    if (files.isElsewhere(ino)) throw new Error("the file still waits for its contents")
  }
  /** The process works there from now on, as another thread of it has said. */
  goTo(path: string): void {
    const errno = this.own.by.chdir(this.h.task, path)
    if (errno !== 0) throw new Error(`nobody can work in ${path}: ${errno}`)
  }
  /**
   * The process has another thread, which leaves the directory where the paths of the first one begin. Answers how. The one where it
   * goes has a file with the same name when it `hasOther`.
   */
  leftBy(way: Way, hasOther = false): () => void {
    const { program, h } = this
    const { kernel } = h.world
    this.own.root.mkdir(ELSEWHERE)
    if (hasOther) this.own.root.put(`${ELSEWHERE}/${NAME}`, CONTENTS, 0o666)
    this.goTo(FOLDER)
    if (way === Way.REUSES) program.from = h.open(FOLDER)
    const other = thread(h, h.task, true)
    h.task.threaded = true
    return () => {
      if (way === Way.REUSES) this.reuses(program.from)
      else this.goTo(ELSEWHERE)
      if (way === Way.ENDS) endProcess(kernel, other, THREAD_OVER)
      const isAlone = !kernel.hasThreads(h.task.slot)
      if (isAlone !== (way === Way.ENDS)) throw new Error(`it ${way}, and is alone: ${isAlone}`)
    }
  }
  /** This number of the process stands for the other directory from now on. */
  private reuses(fd: number): void {
    const { own, h } = this
    own.by.close(h.task, fd)
    const again = own.by.open(h.task, AT_CWD, ELSEWHERE, true, 0, 1, 0, 0)
    if (again !== fd) throw new Error(`it has another number: ${again}`)
  }
  /** That the process still works where the other thread has left it. Another Worker looks. */
  isWhereItWent(f: Findings, way: Way): void {
    const { own, h } = this
    const path = way === Way.REUSES ? FOLDER : ELSEWHERE
    const identityOf = (directory: string): string => {
      const seen = own.by.stat(h.task, AT_CWD, directory, true)
      if (typeof seen === "number") throw new Error(`no directory ${directory}: ${seen}`)
      return `${seen.dev}:${seen.ino}`
    }
    f.equal(`it works in ${path}`, identityOf("."), identityOf(path))
  }
  /** Another Worker has the lock until the program waits for that. Answers how often it has waited. */
  takesLock(): () => number {
    const { mutex } = this.own.kernel
    let waits = 0
    mutex.take()
    this.h.world.kernel.awaitLock = () => {
      waits++
      mutex.drop()
    }
    return () => waits
  }
  /** That a call keeps no directory once it is over. */
  keepsNothing(f: Findings): void {
    const { kernel } = this.h.world
    const { slot } = this.h.task
    f.equal(
      "directories kept",
      [P.Uses, P.UsesToo].map((use) => kernel.proc(slot, use)).join(),
      "0,0",
    )
  }
  answer(question: Question, errno = 0): boolean {
    const isWanted = this.tell(question, errno)
    if (isWanted) this.wake()
    return isWanted
  }
  /** The same without a wake. */
  tell(question: Question, errno: number): boolean {
    return this.own.files.questions.answer(question, -errno)
  }
  /** The core's functions behind a call. */
  get calls(): Readonly<Record<string, (...given: number[]) => bigint>> {
    return (this.h.world.kernel.core as RustCore).kernel as never
  }
  get caller(): number {
    return (this.h.world.kernel.core as RustCore).caller(this.h.task.slot)
  }
  /** A call has waited for the name, and is going to be made again with this answer. */
  isTold(f: Findings, errno: number): void {
    const again = (): number => Number(this.calls.ask!(this.caller) >> 32n)
    this.act = () => {}
    f.equal("stat", this.program.stat(PATH), undefined)
    f.equal("without an answer", again(), Answer.NOT_YET)
    this.tell(this.questions[0]!, errno)
    f.equal("with an answer", again(), Answer.DONE)
  }
  /** Another process of the same Worker looks for the name, and gets it from the page. */
  isAskedByAnother(f: Findings): void {
    this.h.as(1)
    this.act = (question) => {
      this.put()
      this.answer(question)
    }
    f.equal("stat of another process", this.program.stat(PATH), 0)
    this.h.as(0)
    this.state = 0
  }
  wake(): void {
    this.own.wakes.wakeProcess(this.h.task.slot)
  }
  /** Mounts a volume whose root has the number that the folder has in the first one. */
  mount(): void {
    const { root, store, at } = this.own
    root.mkdir(VOLUME)
    store[Head.NEXT_MEMORY_FILE] = fileAt(store, at, this.own.rowOf(FOLDER)) - 1
    root.mount(VOLUME, at.pages / 4, 0o1777)
    root.awaitNames(VOLUME)
  }
  /** While the program first waits, `signal` comes, and its handler does this. A wait for the page goes on after most of them. */
  interrupt(
    handler: () => void,
    act: (question: Question) => void,
    signal: number = USR1,
    flags = RAN,
  ): void {
    const { task } = this.h
    this.own.by.setSignal(task, signal, SignalMode.HANDLE)
    this.program.place.seat.dispatch = () => {
      if (this.program.claimSignal() !== signal) return 0
      handler()
      return flags
    }
    this.act = (question) => {
      if (this.waits === 1) return void this.own.signals.kill(task.pid, signal)
      act(question)
    }
  }
  private get stateAt(): number {
    const { at } = this.h.world
    const row = Head.LOADS + (FIRST_PROCESS_LOAD + this.h.task.slot) * LoadField.WORDS
    return at.base + row + AskField.STATE
  }
  /** What the program's row says about its question. */
  get state(): number {
    return this.h.world.words[this.stateAt]!
  }
  set state(state: number) {
    this.h.world.words[this.stateAt] = state
  }
  /** That the program has asked for these names, one after the other, and nothing of it is left. */
  hasAsked(f: Findings, ...names: readonly string[]): void {
    f.equal("questions", this.questions.map(({ name }) => name).join(), names.join())
    f.equal("the question afterwards", this.state, 0)
    f.isWhole(this.h)
  }
}
