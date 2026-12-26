/**
 * Names that the page brings when a program first wants them. The test is the page. In a process of its own:
 * `LAB_CORE=rust bun packages/waffle/tests/kernel/core/page-names.ts [CASE...]`.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { SignalInfo } from "../../../kernel/abi/calls.ts"
import { Open } from "../../../kernel/abi/wire.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import { Making } from "../../../kernel/core/making.ts"
import { Answer } from "../../../kernel/core/shared-numbers.ts"
import { FIRST_PROCESS_LOAD } from "../../../kernel/core-ts/combined/kernel/memory.ts"
import { AskField, fileAt, LoadField } from "../../../kernel/core-ts/files/src/shared/layout.ts"
import {
  Disposition,
  Errno,
  Head,
  newStat,
  P,
  type Question,
  ROOT_INO,
  Signal,
  SOURCE_WORDS,
  type StoreStat,
  THREAD_OVER,
} from "../core.ts"
import { AT_CWD, newWorker, OTHER, stopClock, type World } from "../world.ts"
import { coreFile } from "./files.ts"
import { type Case, Findings, runCases } from "./findings.ts"
import { Asleep, Program, SECOND_PATH } from "./program.ts"
import { Rights } from "./programs.ts"
import { thread } from "./relatives.ts"
import { chooseCore } from "./version.ts"

const FOLDER = "/open/net"
const NAME = "brought"
const PATH = `${FOLDER}/${NAME}`
const { NOENT, IO, INTR, BADF } = Errno
/** Another directory whose names the page brings, in a volume of its own. */
const VOLUME = "/open/volume"
/** Where a program goes while its call waits. Its names are all here. */
const ELSEWHERE = "/open/elsewhere"
const CONTENTS = new Uint8Array(3).fill(7)
/** No signal that asks the program to end. */
const USR1 = 10
/** What a program's dispatcher answers after a handler, and after one with `SA_RESTART`. */
const [RAN, RAN_AND_RESTARTS] = [1, 1 | 2]

/** How another thread leaves the directory in which a path of the first one begins. */
enum Way {
  LEAVES = "goes elsewhere",
  ENDS = "goes elsewhere and ends",
  REUSES = "gives its number to another one",
}
/** Every call here needs `NAME`, and those with two paths need another one that nobody has. */
const FROM_THERE: Readonly<Record<string, (program: Program) => number | undefined>> = {
  open: (program) => program.open(NAME),
  "open to write": (program) => program.open(NAME, Rights.BOTH),
  stat: (program) => program.stat(NAME),
  access: (program) => program.access(NAME),
  truncate: (program) => program.truncate(NAME, 1),
  link: (program) => program.link(NAME, "second"),
  rename: (program) => program.rename(program.from, NAME, program.from, "second"),
}
const HAS_TWO: ReadonlySet<string> = new Set(["link", "rename"])

/** A page that brings names into one folder, and the program that wants them. */
class Page {
  readonly h = new Hand(false)
  readonly program = new Program(this.h)
  readonly questions: Question[] = []
  /** What it does when the program sleeps. */
  act: (question: Question) => void = () => {}
  waits = 0
  private readonly own: World
  constructor() {
    const { kernel, at, tasks } = this.h.world
    this.own = newWorker(kernel.memory, at, OTHER, tasks)
    this.own.root.awaitNames(FOLDER)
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
    const stat = newStat()
    const errno = this.own.files.stat(ROOT_INO, path, true, stat)
    if (errno < 0) throw new Error(`${path} is not there: ${errno}`)
    return stat
  }
  /** Only what the file is like is there, and its contents come when somebody wants them. */
  promise(): void {
    const source = new Int32Array(SOURCE_WORDS).fill(7)
    this.own.make([{ kind: Making.LATER, path: PATH, mode: 0o666, size: CONTENTS.length, source }])
  }
  fill({ ino, source }: Pick<Question, "ino" | "source">): void {
    const errno = this.own.files.fillContents(ino, source!, CONTENTS)
    if (errno !== 0) throw new Error(`it cannot be filled: ${errno}`)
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
      if (way === Way.REUSES) {
        const { by } = this.own
        by.close(h.task, program.from)
        const again = by.open(h.task, AT_CWD, ELSEWHERE, true, 0, 1, 0, 0)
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

const cases: Record<string, Case> = {
  "a call waits for a name, and finds what the page has brought"(f) {
    const page = new Page()
    const { program } = page
    page.act = (question) => {
      f.equal("the lock meanwhile", page.h.world.lockHolder, 0)
      f.equal("who asks", question.slot, page.h.task.slot)
      page.put()
      page.answer(question)
    }
    f.equal("stat", program.stat(PATH), 0)
    f.equal("waits", page.waits, 1)
    f.equal("open", program.open(PATH), 0)
    f.equal("stat of what is there", program.stat(PATH), 0)
    f.equal("waits", page.waits, 1)
    page.hasAsked(f, NAME)
  },
  "the page answers before the program sleeps"(f) {
    const page = new Page()
    page.hears((question) => {
      page.questions.push(question)
      page.put()
      page.answer(question)
    })
    f.equal("stat", page.program.stat(PATH), 0)
    page.hasAsked(f, NAME)
  },
  "there is no such name, and only the call that has asked believes it"(f) {
    const page = new Page()
    const { program } = page
    page.act = (question) => void page.answer(question, NOENT)
    f.equal("stat", program.stat(PATH), NOENT)
    f.equal("another", program.stat(PATH), NOENT)
    page.act = (question) => {
      page.put()
      page.answer(question)
    }
    f.equal("a third", program.stat(PATH), 0)
    page.hasAsked(f, NAME, NAME, NAME)
  },
  "the page cannot bring it"(f) {
    const page = new Page()
    page.act = (question) => void page.answer(question, IO)
    f.equal("open", page.program.open(PATH), IO)
    f.equal("mkdir", page.program.mkdir(PATH), IO)
    page.hasAsked(f, NAME, NAME)
  },
  "nobody brings names"(f) {
    const page = new Page()
    page.hears(undefined)
    f.equal("stat", page.program.stat(PATH), NOENT)
    f.equal("mkdir", page.program.mkdir(PATH), 0)
    f.equal("stat of what is there", page.program.stat(PATH), 0)
    f.equal("waits", page.waits, 0)
    page.hasAsked(f)
  },
  "a call makes what the page doesn't have"(f) {
    const page = new Page()
    const { program } = page
    page.act = (question) => void page.answer(question, NOENT)
    f.equal("open", program.open(PATH, Rights.READ, 0, Open.CREAT), 0)
    f.equal("open of what is there", program.open(PATH), 0)
    f.equal("mkdir", program.mkdir(`${FOLDER}/directory`), 0)
    page.hasAsked(f, NAME, "directory")
  },
  "a call waits for each name of a path that the page has yet to bring"(f) {
    const page = new Page()
    page.act = (question) => {
      page.put(question.name)
      page.answer(question)
    }
    f.equal("rename", page.program.rename(-2, `${FOLDER}/one`, -2, `${FOLDER}/two`), 0)
    page.hasAsked(f, "one", "two")
  },
  "something else wakes a call that waits for the page"(f) {
    const page = new Page()
    page.act = (question) => {
      if (page.waits < 3) return page.wake()
      page.put()
      page.answer(question)
    }
    f.equal("stat", page.program.stat(PATH), 0)
    f.equal("waits", page.waits, 3)
    page.hasAsked(f, NAME)
  },
  "a call sleeps until the page answers, also beside a signal that the program leaves for later"(
    f,
  ) {
    const page = new Page()
    const { kernel } = page.h.world
    const { slot, pid } = page.h.task
    const MOST = 100
    let offers = 0
    kernel.dispose(slot, Signal.INT, Disposition.Handle, false)
    page.program.place.seat.dispatch = () => {
      if (++offers > MOST) throw new Error("it never sleeps")
      return 0
    }
    page.act = (question) => {
      if (page.waits === 1) return void kernel.kill(pid, Signal.INT)
      page.put()
      page.answer(question)
    }
    f.equal("stat", page.program.stat(PATH), 0)
    f.equal("waits", page.waits, 2)
    page.hasAsked(f, NAME)
  },
  "what the page has brought is gone again"(f) {
    const page = new Page()
    page.act = (question) => {
      page.put()
      if (page.waits === 1) page.take()
      page.answer(question)
    }
    f.equal("stat", page.program.stat(PATH), 0)
    page.hasAsked(f, NAME, NAME)
  },
  "only a handler without SA_RESTART for a signal that asks the program to end does end the wait"(
    f,
  ) {
    for (const [signal, flags, answer] of [
      [Signal.INT, RAN, INTR],
      [Signal.HUP, RAN, INTR],
      [Signal.INT, RAN_AND_RESTARTS, 0],
      [USR1, RAN, 0],
      [Signal.CHLD, RAN, 0],
    ] as const) {
      const page = new Page()
      let handled = 0
      const brings = (question: Question): void => {
        page.put()
        page.answer(question)
      }
      page.interrupt(() => void handled++, brings, signal, flags)
      const what = `signal ${signal}, flags ${flags}`
      f.equal(what, page.program.stat(PATH), answer)
      f.equal(`${what}: handlers`, handled, 1)
      f.equal(`${what}: waits`, page.waits, answer === 0 ? 2 : 1)
      page.hasAsked(f, NAME)
    }
  },
  "a program that was stopped while it waits hears its signal by the same rule"(f) {
    for (const [signal, flags, answer] of [
      [Signal.INT, RAN, INTR],
      [Signal.INT, RAN_AND_RESTARTS, 0],
      [Signal.CHLD, RAN, 0],
    ] as const) {
      const page = new Page()
      const { kernel } = page.h.world
      const { pid, slot } = page.h.task
      const what = `signal ${signal}, flags ${flags}`
      let handled = 0
      const brings = (question: Question): void => {
        page.put()
        page.answer(question)
      }
      page.interrupt(() => void handled++, brings, signal, flags)
      const { act } = page
      page.act = (question) => {
        if (page.waits > 1) return act(question)
        kernel.kill(pid, Signal.STOP)
        f.isTrue(`${what}: it isn't stopped`, kernel.isStopped(slot))
        act(question)
        kernel.kill(pid, Signal.CONT)
      }
      f.equal(what, page.program.stat(PATH), answer)
      f.equal(`${what}: handlers`, handled, 1)
      page.hasAsked(f, NAME)
    }
  },
  "a signal handler wants another name, and the question of the call that waits stays"(f) {
    const page = new Page()
    const { program } = page
    let handled = 0
    const handler = (): void => {
      handled++
      f.equal("stat of the handler", program.stat(`${FOLDER}/other`, SECOND_PATH), 0)
    }
    page.interrupt(handler, () => {
      const question = page.questions[page.waits === 2 ? 1 : 0]!
      page.put(question.name)
      f.equal(`an answer about ${question.name}`, page.answer(question), true)
    })
    f.equal("stat", program.stat(PATH), 0)
    f.equal("handlers", handled, 1)
    f.equal(
      "what waits below the handler's question",
      page.questions[1]!.below!.join(),
      `${page.questions[0]!.number}`,
    )
    page.hasAsked(f, NAME, "other")
  },
  "a signal handler wants the same name in a directory of another volume with the same number"(f) {
    const page = new Page()
    const { program } = page
    page.mount()
    const handler = (): void =>
      f.equal("stat of the handler", program.stat(`${VOLUME}/${NAME}`, SECOND_PATH), NOENT)
    page.interrupt(handler, () => {
      const [first, second] = page.questions
      if (page.waits === 2) return void page.answer(second!, NOENT)
      page.put()
      page.answer(first!)
    })
    f.equal("stat", program.stat(PATH), 0)
    const [first, second] = page.questions
    f.equal("numbers of the directories", second!.what, -first!.what)
    page.hasAsked(f, NAME, NAME)
  },
  "a process doesn't believe what the page has told another one"(f) {
    const page = new Page()
    const { program, h } = page
    page.act = (question) => void page.answer(question, NOENT)
    f.equal("stat", program.stat(PATH), NOENT)
    // The row may have another owner by now, with an answer of its own.
    page.state = -NOENT
    h.as(1)
    page.act = (question) => {
      page.put()
      page.answer(question)
    }
    f.equal("stat of another process", program.stat(PATH), 0)
    h.as(0)
    page.state = 0
    page.hasAsked(f, NAME, NAME)
  },
  "a call finds the name in the directory where it began, which another thread has left"(f) {
    for (const way of Object.values(Way))
      for (const [what, call] of Object.entries(FROM_THERE)) {
        const page = new Page()
        const leaves = page.leftBy(way)
        page.act = (question) => {
          if (question.name !== NAME) return void page.answer(question, NOENT)
          leaves()
          page.putFile()
          page.answer(question)
        }
        const own = new Findings()
        own.equal("the call", call(page.program), 0)
        page.keepsNothing(own)
        const hasTwo = HAS_TWO.has(what)
        page.hasAsked(own, ...(hasTwo ? [NAME, "second"] : [NAME]))
        if (hasTwo) page.look(`${FOLDER}/second`)
        f.wrong.push(...own.wrong.map((text) => `${what} when it ${way}: ${text}`))
      }
  },
  "a thread waits for the lock before it asks, because it keeps its directory"(f) {
    const page = new Page()
    const { program, h } = page
    thread(h, h.task, true)
    h.task.threaded = true
    page.act = (question) => {
      page.put()
      page.answer(question)
    }
    const waits = page.takesLock()
    f.equal("stat", program.stat(PATH), 0)
    f.equal("waits for the lock", waits(), 1)
    f.equal("waits for the page", page.waits, 1)
    page.keepsNothing(f)
    page.hasAsked(f, NAME)
  },
  "the number that stands for the working directory is no descriptor"(f) {
    for (const isThreaded of [false, true]) {
      const page = new Page()
      if (isThreaded) page.leftBy(Way.LEAVES)
      else page.goTo(FOLDER)
      const what = isThreaded ? "with threads" : "with one thread"
      f.equal(`fstat, ${what}`, page.program.fstat(AT_CWD), BADF)
      f.equal(`its names, ${what}`, page.program.names(AT_CWD), BADF)
      page.keepsNothing(f)
      page.hasAsked(f)
    }
  },
  "a call whose directory was left has it no longer after that"(f) {
    const page = new Page()
    const leaves = page.leftBy(Way.REUSES, true)
    page.act = (question) => {
      leaves()
      page.answer(question, NOENT)
    }
    f.equal("stat", page.program.stat(NAME), NOENT)
    page.keepsNothing(f)
    f.equal("stat of the other one", page.program.stat(NAME), 0)
    page.hasAsked(f, NAME)
  },
  "after a handler a call begins where the process is by then"(f) {
    const page = new Page()
    page.leftBy(Way.LEAVES, true)
    const handler = (): void => {
      page.keepsNothing(f)
      page.goTo(ELSEWHERE)
      f.equal("stat of the handler", page.program.stat(NAME, SECOND_PATH), 0)
    }
    page.interrupt(handler, () => f.wrong.push("it asks for the name in the directory of before"))
    f.equal("stat", page.program.stat(NAME), 0)
    page.keepsNothing(f)
    page.hasAsked(f, NAME)
  },
  "a call that TypeScript goes on with has the directory where it began"(f) {
    for (const way of Object.values(Way)) {
      const page = new Page()
      const leaves = page.leftBy(way)
      page.act = (question) => {
        if (question.source) page.fill(question)
        else {
          leaves()
          page.promise()
        }
        page.answer(question)
      }
      f.equal(`open when it ${way}`, page.program.open(NAME), 0)
      page.keepsNothing(f)
      // After contents, TypeScript leaves in the row that it has to look again. Its next question takes the row anyway.
      page.state = 0
      page.hasAsked(f, NAME, "")
    }
  },
  "a process with one thread keeps no directory"(f) {
    const page = new Page()
    page.goTo(FOLDER)
    page.act = (question) => {
      page.keepsNothing(f)
      page.putFile()
      page.answer(question)
    }
    f.equal("stat", page.program.stat(NAME), 0)
    page.hasAsked(f, NAME)
  },
  "a program doesn't believe what one beside it was told that still waits for the page"(f) {
    const page = new Page()
    // Nobody wakes it yet.
    page.act = (question) => void page.tell(question, NOENT)
    f.equal("stat", page.program.stat(PATH), undefined)
    page.isAskedByAnother(f)
    page.hasAsked(f, NAME, NAME)
  },
  "nor what one was told that waits for the disk after that"(f) {
    const page = new Page()
    page.isTold(f, NOENT)
    page.calls.ask_disk!(page.caller, 0)
    page.isAskedByAnother(f)
    page.hasAsked(f, NAME, NAME)
  },
  "an answer holds for one name in one directory"(f) {
    for (const [path, name] of [
      [`${FOLDER}/other`, "other"],
      [`${VOLUME}/${NAME}`, NAME],
    ] as const) {
      const page = new Page()
      page.mount()
      page.isTold(f, NOENT)
      // By now the way of the call leads to another name.
      page.act = (question) => void page.answer(question, IO)
      f.equal(`stat of ${path}`, page.program.stat(path), IO)
      page.hasAsked(f, NAME, name)
    }
  },
  "the page answers when a call that was woken is about to wait again"(f) {
    const page = new Page()
    page.isTold(f, NOENT)
    page.calls.asked_over!(page.caller)
    page.hasAsked(f, NAME)
  },
}

stopClock()
await chooseCore(process.env.LAB_CORE, coreFile)
await runCases(cases, () => false)
