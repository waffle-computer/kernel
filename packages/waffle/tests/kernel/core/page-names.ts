/**
 * Names that the page brings when a program first wants them. The test is the page. In a process of its own:
 * `LAB_CORE=rust bun packages/waffle/tests/kernel/core/page-names.ts [CASE...]`.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Open } from "../../../kernel/abi/wire.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import { Answer } from "../../../kernel/core/shared-numbers.ts"
import { FIRST_PROCESS_LOAD } from "../../../kernel/core-ts/combined/kernel/memory.ts"
import { AskField, fileAt, LoadField } from "../../../kernel/core-ts/files/src/shared/layout.ts"
import { Volumes } from "../../../kernel/core-ts/late/volumes.ts"
import { Disposition, Errno, Head, P, type Question, Signal } from "../core.ts"
import { newWorker, OTHER, stopClock, type World } from "../world.ts"
import { coreFile } from "./files.ts"
import { type Case, type Findings, runCases } from "./findings.ts"
import { Asleep, Program, SECOND_PATH } from "./program.ts"
import { Rights } from "./programs.ts"
import { chooseCore } from "./version.ts"

const FOLDER = "/open/net"
const NAME = "brought"
const PATH = `${FOLDER}/${NAME}`
const { NOENT, IO } = Errno
/** Another directory whose names the page brings, in a volume of its own. */
const VOLUME = "/open/volume"
/** What a program's dispatcher answers after a handler. */
const RAN = 1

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
    const { files, kernel } = this.h.world
    files.questions.tell = tell
    const core = kernel.core as RustCore | undefined
    if (core) core.onAsk = tell
  }
  /** The file is there from now on. */
  put(name = NAME): void {
    const errno = this.own.files.makeDirs(`${FOLDER}/${name}`)
    if (errno < 0) throw new Error(`it cannot be made: ${errno}`)
  }
  take(name = NAME): void {
    this.own.files.rmdir(1, `${FOLDER}/${name}`)
  }
  answer(question: Question, errno = 0): boolean {
    const isWanted = this.own.files.questions.answer(question, -errno)
    if (isWanted) this.wake()
    return isWanted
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
  /** While the program first waits, a signal comes, and its handler does this. */
  interrupt(handler: () => void, act: (question: Question) => void): void {
    const { kernel } = this.h.world
    const { slot, pid } = this.h.task
    kernel.dispose(slot, Signal.INT, Disposition.Handle, false)
    this.program.place.seat.dispatch = () => {
      if (kernel.claimSignal(slot) !== Signal.INT) return 0
      handler()
      return RAN
    }
    this.act = (question) => {
      if (this.waits === 1) return void kernel.kill(pid, Signal.INT)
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
      f.equal("the lock meanwhile", page.h.world.files.lock.holder, 0)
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
  "a signal handler wants another name, and the call that waits asks again"(f) {
    const page = new Page()
    const { program } = page
    let handled = 0
    const handler = (): void => {
      handled++
      f.equal("stat of the handler", program.stat(`${FOLDER}/other`, SECOND_PATH), 0)
    }
    page.interrupt(handler, (question) => {
      page.put(question.name)
      page.answer(question)
    })
    f.equal("stat", program.stat(PATH), 0)
    f.equal("handlers", handled, 1)
    f.equal("an answer to the first question", page.answer(page.questions[0]!), false)
    page.hasAsked(f, NAME, "other", NAME)
  },
  "a signal handler wants the same name in a directory of another volume with the same number"(f) {
    const page = new Page()
    const { program } = page
    page.mount()
    const handler = (): void =>
      f.equal("stat of the handler", program.stat(`${VOLUME}/${NAME}`, SECOND_PATH), NOENT)
    page.interrupt(handler, (question) => {
      if (page.questions.length === 2) return void page.answer(question, NOENT)
      page.put()
      page.answer(question)
    })
    f.equal("stat", program.stat(PATH), 0)
    const [first, second] = page.questions
    f.equal("numbers of the directories", second!.what, -first!.what)
    page.hasAsked(f, NAME, NAME, NAME)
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
  "the page answers when a call that was woken is about to wait again"(f) {
    const page = new Page()
    const { program, h } = page
    const core = h.world.kernel.core as RustCore
    const { ask, asked_over } = core.kernel as Record<string, (caller: number) => bigint>
    const caller = core.caller(h.task.slot)
    const again = (): number => Number(ask!(caller) >> 32n)
    page.act = () => {}
    f.equal("stat", program.stat(PATH), undefined)
    f.equal("without an answer", again(), Answer.NOT_YET)
    page.answer(page.questions[0]!, NOENT)
    f.equal("with an answer", again(), Answer.DONE)
    asked_over!(caller)
    page.hasAsked(f, NAME)
  },
}

stopClock()
await chooseCore(process.env.LAB_CORE, coreFile)
await runCases(cases, () => false)
