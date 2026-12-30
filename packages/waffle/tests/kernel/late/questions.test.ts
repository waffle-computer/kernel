/** What a process asks the page while signal handlers of it ask too. Its calls are those of a program, for names that only the page can bring. */
import { afterAll, expect, test } from "bun:test"
import { FOLLOW, STAT_BYTES } from "../../../kernel/abi/file-calls.ts"
import type { PageCore } from "../../../kernel/core/page.ts"
import { QuestionsInRust } from "../../../kernel/core/questions-in-rust.ts"
import { Waiting, type Waiter } from "../../../kernel/late/waiting.ts"
import { Errno, P, Signal } from "../../../kernel/tables/layout.ts"
import type { PendingQuestions, Question } from "../../../kernel/worker/task/questions.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { type Answer, Ended, Program } from "../compare/program.ts"
import { Core } from "../core/builds.ts"
import { OwnPage } from "../core/own-page.ts"
import { endProcess, setProcessWord } from "../processes.ts"
import { chooseForFile } from "../scene.ts"
import { AT_CWD, makeWorld, type World } from "../world.ts"

const core = await chooseForFile(afterAll)

/** The page brings the names in here. */
const FOLDER = "/brought"
const [OUTER, INNER, DEEPER] = ["outer", "inner", "deeper"] as const
/** What the page answers when it can't bring something, and what the program's call returns then. */
const LOST = -Errno.IO
const TOLD = Errno.IO
const { WAITS } = Ended

interface Scene {
  /** Whether the page has its own instance of the core in Rust. */
  readonly isReady?: () => boolean
}
interface Asking {
  readonly world: World
  /** Who asks. */
  readonly task: Task
  readonly questions: PendingQuestions
}
/** The page answers with a core of its own when that is in Rust. In TypeScript it writes into the row itself. */
function answersOf({ world, questions }: Omit<Asking, "task">, isReady: () => boolean) {
  if (core === Core.TYPESCRIPT) return questions
  const page = new OwnPage(world).core
  const ask: PageCore["ask"] = (call) => (isReady() ? page.ask(call) : undefined)
  return new QuestionsInRust({ ask, kernel: page.kernel })
}
function scene({ isReady = () => true }: Scene = {}) {
  const world = makeWorld()
  world.root.mkdir(FOLDER)
  world.root.awaitNames(FOLDER)
  const [, task, other] = world.tasks as [Task, Task, Task]
  const questions: PendingQuestions = world.files.questions
  const { kernel } = world
  const seen = {
    proc: (slot: number, field: P) => kernel.proc(slot, field),
    wakeProcess: (slot: number) => world.wakes.wakeProcess(slot),
  }
  const answers = answersOf({ world, questions }, isReady)
  const waiting = new Waiting(seen, answers)
  const waiters = new Map<string, Waiter>()
  questions.tell = (question) => void waiters.set(question.name!, waiting.of(question))
  const wakesOf = ({ slot }: Task): number => kernel.proc(slot, P.Wake)
  const before = new Map(world.tasks.map((task) => [task, wakesOf(task)]))
  return {
    world,
    task,
    other,
    questions,
    answers,
    waiting,
    /** How often this process was woken. */
    woken: (who = task) => wakesOf(who) - before.get(who)!,
    /**
     * Looks for a name, which is one call of a program. Each has a program of its own, because one that calls again has jumped out of
     * the call in which it waited.
     */
    ask: (name: string, who = task): Answer =>
      new Program(world)
        .as(who)
        .call("path_filestat_ext", AT_CWD, FOLLOW, `${FOLDER}/${name}`, STAT_BYTES),
    waits: (name: string) => waiting.has(waiters.get(name)!),
    answer: (name: string, errno: number) => waiting.answer(waiters.get(name)!, errno),
  }
}

test("a question of a handler leaves the one below it open, and then the row is that one's again", () => {
  const { task, questions, ask, waits, answer, woken } = scene()
  expect(ask(OUTER)).toBe(WAITS)
  questions.putAside(task.slot)
  expect(ask(INNER)).toBe(WAITS)
  expect([waits(OUTER), waits(INNER)]).toEqual([true, true])
  answer(INNER, LOST)
  expect([waits(OUTER), woken()]).toEqual([true, 1])
  expect(ask(INNER)).toBe(TOLD)
  expect([waits(OUTER), waits(INNER)]).toEqual([true, false])
  questions.bringBack(task.slot)
  expect(ask(OUTER)).toBe(WAITS)
  answer(OUTER, LOST)
  expect([ask(OUTER), woken()]).toEqual([TOLD, 2])
})

test("an answer that comes during a handler's question is kept", () => {
  const { task, questions, waiting, ask, answer, waits, woken } = scene()
  ask(OUTER)
  questions.putAside(task.slot)
  ask(INNER)
  answer(OUTER, LOST)
  waiting.answerAgain()
  expect([waits(OUTER), waits(INNER), woken()]).toEqual([true, true, 0])
  answer(INNER, LOST)
  expect(ask(INNER)).toBe(TOLD)
  questions.bringBack(task.slot)
  expect(ask(OUTER)).toBe(WAITS)
  waiting.answerAgain()
  expect([ask(OUTER), woken()]).toEqual([TOLD, 2])
})

test("an answer that comes before the handler asks is still there after it", () => {
  const { task, questions, ask, answer } = scene()
  ask(OUTER)
  questions.putAside(task.slot)
  answer(OUTER, LOST)
  ask(INNER)
  questions.withdraw(task.slot)
  questions.bringBack(task.slot)
  expect(ask(OUTER)).toBe(TOLD)
})

test("a handler that wants the same as the call below it has a question of its own", () => {
  const { task, questions, answers, ask } = scene()
  const asked: Question[] = []
  questions.tell = (question) => void asked.push(question)
  ask(OUTER)
  questions.putAside(task.slot)
  ask(OUTER)
  expect(asked.map(({ below }) => below)).toEqual([[], [asked[0]!.number]])
  expect(answers.answer(asked[1]!, LOST)).toBe(true)
  expect(ask(OUTER)).toBe(TOLD)
  questions.bringBack(task.slot)
  expect(answers.stateOf(task.slot)).toBe(asked[0]!.number)
})

test("handlers of handlers each keep theirs, and one that is left lets only its own go", () => {
  const { task, questions, ask, waits } = scene()
  const all = (): boolean[] => [waits(OUTER), waits(INNER), waits(DEEPER)]
  ask(OUTER)
  questions.putAside(task.slot)
  ask(INNER)
  questions.putAside(task.slot)
  ask(DEEPER)
  expect(all()).toEqual([true, true, true])
  // The deeper handler jumps to the other one, out of both calls.
  questions.bringBack(task.slot)
  questions.withdraw(task.slot)
  expect(all()).toEqual([true, false, false])
  questions.bringBack(task.slot)
  questions.withdraw(task.slot)
  expect(all()).toEqual([false, false, false])
})

test("nobody waits any more when a handler has asked, has its answer, and jumps out", () => {
  const { task, questions, ask, answer, waits } = scene()
  ask(OUTER)
  questions.putAside(task.slot)
  ask(INNER)
  answer(INNER, 0)
  expect(waits(OUTER)).toBe(true)
  questions.bringBack(task.slot)
  questions.withdraw(task.slot)
  expect(waits(OUTER)).toBe(false)
})

test("a call that gave up waits no more, also when the process asks something else by then", () => {
  const { task, questions, ask, waits } = scene()
  ask(OUTER)
  questions.withdraw(task.slot)
  ask(INNER)
  expect([waits(OUTER), waits(INNER)]).toEqual([false, true])
})

test("a question that is still on its way ends no other", () => {
  const { task, questions, ask, waits } = scene()
  ask(OUTER)
  questions.putAside(task.slot)
  questions.tell = () => {}
  ask(INNER)
  expect(waits(OUTER)).toBe(true)
})

for (const [what, change] of Object.entries<(all: Asking) => void>({
  "another program in its place": ({ questions, task }) => questions.forget(task.slot),
  "another process": ({ world, task }) =>
    setProcessWord(world.kernel, task.slot, P.Pid, task.pid + 1),
  "a kill": ({ world, task }) => world.signals.kill(task.pid, Signal.KILL),
  "its end": ({ world, task }) => endProcess(world.kernel, task.slot, 0),
}))
  test(`${what} ends what a process and its handler wait for`, () => {
    const all = scene()
    all.ask(OUTER)
    all.questions.putAside(all.task.slot)
    all.ask(INNER)
    expect([all.waits(OUTER), all.waits(INNER)]).toEqual([true, true])
    change(all)
    expect([all.waits(OUTER), all.waits(INNER)]).toEqual([false, false])
  })

test("a process looks again after an answer without an errno", () => {
  const { ask, answer, waits } = scene()
  ask(OUTER)
  answer(OUTER, 0)
  expect(ask(OUTER)).toBe(WAITS)
  expect(waits(OUTER)).toBe(true)
})

test("a process that looks again finds what the page has brought", () => {
  const { world, ask, answer, waits, woken } = scene()
  expect(ask(OUTER)).toBe(WAITS)
  world.root.mkdir(`${FOLDER}/${OUTER}`)
  answer(OUTER, 0)
  expect([ask(OUTER), waits(OUTER), woken()]).toEqual([0, false, 1])
})

test("an answer is only for the process that has asked", () => {
  const { other, ask, answer, waits, woken } = scene()
  expect([ask(OUTER), ask(INNER, other)]).toEqual([WAITS, WAITS])
  answer(OUTER, LOST)
  expect([woken(), woken(other)]).toEqual([1, 0])
  expect([waits(INNER), ask(INNER, other), ask(OUTER)]).toEqual([true, WAITS, TOLD])
  answer(INNER, LOST)
  expect([woken(), woken(other), ask(INNER, other)]).toEqual([1, 1, TOLD])
})

test.skipIf(core === Core.TYPESCRIPT)("an answer waits until the page has its core", () => {
  let isReady = false
  const { waiting, ask, answer, waits, woken } = scene({ isReady: () => isReady })
  expect(ask(OUTER)).toBe(WAITS)
  answer(OUTER, LOST)
  waiting.answerAgain()
  expect([waits(OUTER), woken(), ask(OUTER)]).toEqual([true, 0, WAITS])
  isReady = true
  waiting.answerAgain()
  expect([ask(OUTER), woken()]).toEqual([TOLD, 1])
})
