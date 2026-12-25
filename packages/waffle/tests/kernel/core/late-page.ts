/** A page that brings names and contents of files when a program first wants them, as the test tells it to. */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { SignalInfo } from "../../../kernel/abi/calls.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import { Answer } from "../../../kernel/core/shared-numbers.ts"
import { FIRST_PROCESS_LOAD } from "../../../kernel/core-ts/combined/kernel/memory.ts"
import { AskField, fileAt, LoadField } from "../../../kernel/core-ts/files/src/shared/layout.ts"
import { Volumes } from "../../../kernel/core-ts/late/volumes.ts"
import {
  Disposition,
  Head,
  newStat,
  P,
  type Question,
  ROOT_INO,
  type StoreStat,
  THREAD_OVER,
} from "../core.ts"
import { AT_CWD, newWorker, OTHER, type World } from "../world.ts"
import type { Findings } from "./findings.ts"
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

/** How another thread leaves the directory in which a path of the first one begins. */
export enum Way {
  LEAVES = "goes elsewhere",
  ENDS = "goes elsewhere and ends",
  REUSES = "gives its number to another one",
}

/** A page that brings names into one folder, and the program that wants them. */
export class Page {
  readonly h = new Hand(false)
  readonly program = new Program(this.h)
  readonly questions: Question[] = []
  /** What it does when the program sleeps. */
  act: (question: Question) => void = () => {}
  waits = 0
  readonly own: World
  constructor() {
    const { kernel, at, tasks } = this.h.world
    this.own = newWorker(kernel.memory, at, OTHER, tasks)
    this.own.files.actFor(0, 0)
    this.own.files.makeDirs(FOLDER)
    this.own.files.awaitNames(FOLDER)
    this.hears((question) => this.questions.push(question))
    this.program.onPark = () => {
      this.waits++
      this.act(this.questions.at(-1)!)
      if (kernel.proc(this.h.task.slot, P.Wake) === kernel.parkedAt) throw new Asleep("it waits")
    }
  }
  hears(tell: ((question: Question) => void) | undefined): void {
    this.h.world.files.questions.tell = tell
  }
  /** The file is there from now on. */
  put(name = NAME): void {
    const errno = this.own.files.makeDirs(`${FOLDER}/${name}`)
    if (errno < 0) throw new Error(`it cannot be made: ${errno}`)
  }
  take(name = NAME): void {
    this.own.files.rmdir(1, `${FOLDER}/${name}`)
  }
  /** The same as a file. */
  putFile(): void {
    this.promise()
    const { source, row } = this.look(PATH)
    this.fill({ ino: row, source })
  }
  look(path: string): StoreStat {
    const stat = newStat()
    const errno = this.own.files.stat(ROOT_INO, path, true, stat)
    if (errno < 0) throw new Error(`${path} is not there: ${errno}`)
    return stat
  }
  /** Only what the file is like is there, and its contents come when somebody wants them. */
  promise(): void {
    const { source } = newStat()
    const errno = this.own.files.pend(PATH, source.fill(7), CONTENTS.length, 0o666)
    if (errno < 0) throw new Error(`it cannot be promised: ${errno}`)
  }
  fill({ ino, source }: Pick<Question, "ino" | "source">): void {
    const errno = this.own.files.fillContents(ino, source!, CONTENTS)
    if (errno !== 0) throw new Error(`it cannot be filled: ${errno}`)
  }
  /** The process works there from now on, as another thread of it has said. */
  goTo(path: string): void {
    const errno = this.own.calls.enter(this.h.task.home, ROOT_INO, path)
    if (errno !== 0) throw new Error(`nobody can work in ${path}: ${errno}`)
  }
  /**
   * The process has another thread, which leaves the directory where the paths of the first one begin. Answers how. The one where it
   * goes has a file with the same name when it `hasOther`.
   */
  leftBy(way: Way, hasOther = false): () => void {
    const { program, h } = this
    const { kernel } = h.world
    this.own.files.makeDirs(ELSEWHERE)
    if (hasOther) this.own.files.putNow(`${ELSEWHERE}/${NAME}`, CONTENTS, 0o666)
    this.goTo(FOLDER)
    if (way === Way.REUSES) program.from = h.open(FOLDER)
    const other = thread(h, h.task, true)
    h.task.threaded = true
    return () => {
      if (way === Way.REUSES) {
        const { calls } = this.own
        calls.close(h.task, program.from)
        const again = calls.open(h.task, AT_CWD, ELSEWHERE, true, 0, 1, 0, 0)
        if (again !== program.from) throw new Error(`it has another number: ${again}`)
        return
      }
      this.goTo(ELSEWHERE)
      if (way === Way.ENDS) kernel.end(other, THREAD_OVER)
    }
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
    this.own.kernel.wakeProcess(this.h.task.slot)
  }
  /** Mounts a volume whose root has the number that the folder has in the first one. */
  mount(): void {
    const { files } = this.own
    files.makeDirs(VOLUME)
    files.w[Head.NEXT_MEMORY_FILE] = fileAt(files.w, files.at, this.h.look(FOLDER).ino) - 1
    if (new Volumes(files).mount(VOLUME, { mode: 0o1777 }) < 0) throw new Error("no volume")
    files.awaitNames(VOLUME)
  }
  /** While the program first waits, `signal` comes, and its handler does this. A wait for the page goes on after most of them. */
  interrupt(
    handler: () => void,
    act: (question: Question) => void,
    signal: number = USR1,
    flags = RAN,
  ): void {
    const { kernel, calls } = this.own
    const { task } = this.h
    kernel.dispose(task.slot, signal, Disposition.Handle, false)
    this.program.place.seat.dispatch = () => {
      if (calls.claim(task, new SignalInfo()) !== signal) return 0
      handler()
      return flags
    }
    this.act = (question) => {
      if (this.waits === 1) return void kernel.kill(task.pid, signal)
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
