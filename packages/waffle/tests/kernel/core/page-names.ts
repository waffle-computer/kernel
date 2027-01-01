/**
 * Names that the page brings when a program first wants them. The test is the page. In a process of its own:
 * `LAB_CORE=rust bun packages/waffle/tests/kernel/core/page-names.ts [CASE...]`.
 */
import { Open, SignalMode } from "../../../kernel/abi/wire.ts"
import { Errno, Signal } from "../../../kernel/tables/layout.ts"
import type { Question } from "../../../kernel/worker/task/questions.ts"
import { AT_CWD, stopClock } from "../world.ts"
import { coreFile } from "./files.ts"
import { type Case, Findings, runCases } from "./findings.ts"
import {
  CONTENTS,
  ELSEWHERE,
  FOLDER,
  NAME,
  Page,
  PATH,
  RAN,
  USR1,
  VOLUME,
  Way,
} from "./late-page.ts"
import { BUFFER, type Program, SECOND_PATH } from "./program.ts"
import { Rights } from "./programs.ts"
import { thread } from "./relatives.ts"
import { chooseCore } from "./version.ts"

const { NOENT, IO, INTR, BADF } = Errno
/** What a program's dispatcher answers after a handler with `SA_RESTART`. */
const RAN_AND_RESTARTS = RAN | 2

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
/** What the program reads from the file that it has just opened. */
function contentsOf({ program }: Page): string {
  program.list([BUFFER, CONTENTS.length + 1])
  if (program.read(program.opened!) !== 0) throw new Error("the file can't be read")
  return program.bytes.slice(BUFFER, BUFFER + program.moved!).join()
}
/** `which` looks for a program with both. */
const LOOKUPS = ["stat", "access"] as const
const HAS_TWO: ReadonlySet<string> = new Set(["link", "rename"])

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
    const { pid } = page.h.task
    const MOST = 100
    let offers = 0
    page.h.world.by.setSignal(page.h.task, Signal.INT, SignalMode.HANDLE)
    page.program.place.seat.dispatch = () => {
      if (++offers > MOST) throw new Error("it never sleeps")
      return 0
    }
    page.act = (question) => {
      if (page.waits === 1) return void page.h.world.signals.kill(pid, Signal.INT)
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
    const rows = [
      [Signal.INT, RAN, INTR],
      [Signal.HUP, RAN, INTR],
      [Signal.INT, RAN_AND_RESTARTS, 0],
      [Signal.HUP, RAN_AND_RESTARTS, 0],
      [USR1, RAN, 0],
      [Signal.CHLD, RAN, 0],
      [Signal.CHLD, RAN_AND_RESTARTS, 0],
    ] as const
    for (const [call, [signal, flags, answer]] of LOOKUPS.flatMap((call) =>
      rows.map((row) => [call, row] as const),
    )) {
      const page = new Page()
      let handled = 0
      const brings = (question: Question): void => {
        page.put()
        page.answer(question)
      }
      page.interrupt(() => void handled++, brings, signal, flags)
      const what = `${call}, signal ${signal}, flags ${flags}`
      f.equal(what, page.program[call](PATH), answer)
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
        page.h.world.signals.kill(pid, Signal.STOP)
        f.isTrue(`${what}: it isn't stopped`, kernel.isStopped(slot))
        act(question)
        page.h.world.signals.kill(pid, Signal.CONT)
      }
      f.equal(what, page.program.stat(PATH), answer)
      f.equal(`${what}: handlers`, handled, 1)
      f.equal(`${what}: waits`, page.waits, answer === 0 ? 2 : 1)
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
        page.isWhereItWent(own, way)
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
  "a call that waits for a name and then for its contents has the directory where it began"(f) {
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
      f.equal(`its contents when it ${way}`, contentsOf(page), CONTENTS.join())
      page.keepsNothing(f)
      page.isWhereItWent(f, way)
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
