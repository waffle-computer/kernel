/** What a process asks the page while signal handlers of it ask too. */
import { afterAll, expect, test } from "bun:test"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import type { PageCore } from "../../../kernel/core/page.ts"
import { QuestionsInRust } from "../../../kernel/core/questions-in-rust.ts"
import { Waiting, type Waiter } from "../../../kernel/late/waiting.ts"
import { Core } from "../core/builds.ts"
import { OwnPage } from "../core/own-page.ts"
import { type Kernel, Questions } from "../core.ts"
import { P, ProcState } from "../../../kernel/tables/layout.ts"
import type { Question } from "../../../kernel/worker/task/questions.ts"
import { Errno as StoreErrno } from "../../../kernel/tables/files.ts"
import { chooseForFile } from "../scene.ts"
import { makeWorld } from "../world.ts"

const core = await chooseForFile(afterAll)

const SLOT = 3
const PID = 41
const [OUTER, INNER, DEEPER] = [11, 12, 13] as const
const NO_NAME = 0
const LOST = -StoreErrno.IO

interface Scene {
  /** Whether the page has its own instance of the core in Rust. */
  readonly isReady?: () => boolean
}
function scene({ isReady = () => true }: Scene = {}) {
  const world = makeWorld()
  const questions = new Questions(world.store)
  const words: Partial<Record<P, number>> = { [P.State]: ProcState.Running, [P.Pid]: PID }
  const before = world.kernel.proc(SLOT, P.Wake)
  const kernel = {
    proc: (_slot: number, field: P) => words[field] ?? 0,
    wakeProcess: (slot: number) => world.kernel.wakeProcess(slot),
  } as unknown as Kernel
  // The process asks in the same way on both cores, and the page answers with its own.
  const inRust = (): QuestionsInRust => {
    const page = new OwnPage(world).core
    const ask: PageCore["ask"] = (call) => (isReady() ? page.ask(call) : undefined)
    return new QuestionsInRust({ ask, kernel: page.kernel })
  }
  const answers = core === Core.TYPESCRIPT ? undefined : inRust()
  const waiting = new Waiting(kernel, answers ?? questions)
  const waiters = new Map<number, Waiter>()
  questions.tell = (question: Question) => void waiters.set(question.what, waiting.of(question))
  return {
    questions,
    waiting,
    words,
    woken: () => world.kernel.proc(SLOT, P.Wake) - before,
    ask: (what: number) => questions.ask(SLOT, 1, what, NO_NAME, {}),
    waits: (what: number) => waiting.has(waiters.get(what)!),
    answer: (what: number, errno: number) => waiting.answer(waiters.get(what)!, errno),
  }
}

test("a question of a handler leaves the one below it open, and then the row is that one's again", () => {
  const { questions, ask, waits, answer, woken } = scene()
  expect(ask(OUTER)).toBe(BLOCK)
  questions.putAside(SLOT)
  expect(ask(INNER)).toBe(BLOCK)
  expect([waits(OUTER), waits(INNER)]).toEqual([true, true])
  answer(INNER, LOST)
  expect([waits(OUTER), woken()]).toEqual([true, 1])
  expect(ask(INNER)).toBe(LOST)
  expect([waits(OUTER), waits(INNER)]).toEqual([true, false])
  questions.bringBack(SLOT)
  expect(ask(OUTER)).toBe(BLOCK)
  answer(OUTER, LOST)
  expect([ask(OUTER), woken()]).toEqual([LOST, 2])
})

test("an answer that comes during a handler's question is kept", () => {
  const { questions, waiting, ask, answer, waits, woken } = scene()
  ask(OUTER)
  questions.putAside(SLOT)
  ask(INNER)
  answer(OUTER, LOST)
  waiting.answerAgain()
  expect([waits(OUTER), waits(INNER), woken()]).toEqual([true, true, 0])
  answer(INNER, LOST)
  expect(ask(INNER)).toBe(LOST)
  questions.bringBack(SLOT)
  expect(ask(OUTER)).toBe(BLOCK)
  waiting.answerAgain()
  expect([ask(OUTER), woken()]).toEqual([LOST, 2])
})

test("an answer that comes before the handler asks is still there after it", () => {
  const { questions, ask, answer } = scene()
  ask(OUTER)
  questions.putAside(SLOT)
  answer(OUTER, LOST)
  ask(INNER)
  questions.withdraw(SLOT)
  questions.bringBack(SLOT)
  expect(ask(OUTER)).toBe(LOST)
})

test("a handler that wants the same as the call below it has a question of its own", () => {
  const { questions, ask } = scene()
  const asked: Question[] = []
  questions.tell = (question) => void asked.push(question)
  ask(OUTER)
  questions.putAside(SLOT)
  ask(OUTER)
  expect(asked.map(({ below }) => below)).toEqual([[], [asked[0]!.number]])
  questions.answer(asked[1]!, LOST)
  expect(ask(OUTER)).toBe(LOST)
  questions.bringBack(SLOT)
  expect(questions.isOpen(asked[0]!)).toBe(true)
})

test("handlers of handlers each keep theirs, and one that is left lets only its own go", () => {
  const { questions, ask, waits } = scene()
  const all = (): boolean[] => [waits(OUTER), waits(INNER), waits(DEEPER)]
  ask(OUTER)
  questions.putAside(SLOT)
  ask(INNER)
  questions.putAside(SLOT)
  ask(DEEPER)
  expect(all()).toEqual([true, true, true])
  // The deeper handler jumps to the other one, out of both calls.
  questions.bringBack(SLOT)
  questions.withdraw(SLOT)
  expect(all()).toEqual([true, false, false])
  questions.bringBack(SLOT)
  questions.withdraw(SLOT)
  expect(all()).toEqual([false, false, false])
})

test("nobody waits any more when a handler has asked, has its answer, and jumps out", () => {
  const { questions, ask, answer, waits } = scene()
  ask(OUTER)
  questions.putAside(SLOT)
  ask(INNER)
  answer(INNER, 0)
  expect(waits(OUTER)).toBe(true)
  questions.bringBack(SLOT)
  questions.withdraw(SLOT)
  expect(waits(OUTER)).toBe(false)
})

test("a call that gave up waits no more, also when the process asks something else by then", () => {
  const { questions, ask, waits } = scene()
  ask(OUTER)
  questions.withdraw(SLOT)
  ask(INNER)
  expect([waits(OUTER), waits(INNER)]).toEqual([false, true])
})

test("a question that is still on its way ends no other", () => {
  const { questions, ask, waits } = scene()
  ask(OUTER)
  questions.putAside(SLOT)
  questions.tell = () => {}
  ask(INNER)
  expect(waits(OUTER)).toBe(true)
})

for (const [what, change] of Object.entries<
  (scene: { readonly questions: Questions; words: Partial<Record<P, number>> }) => void
>({
  "another program in its place": ({ questions }) => questions.forget(SLOT),
  "another process": ({ words }) => (words[P.Pid] = PID + 1),
  "a kill": ({ words }) => (words[P.Kill] = 9),
  "its end": ({ words }) => (words[P.State] = ProcState.Zombie),
}))
  test(`${what} ends what a process and its handler wait for`, () => {
    const all = scene()
    all.ask(OUTER)
    all.questions.putAside(SLOT)
    all.ask(INNER)
    change(all)
    expect([all.waits(OUTER), all.waits(INNER)]).toEqual([false, false])
  })

test("a process looks again after an answer without an errno", () => {
  const { ask, answer, waits } = scene()
  ask(OUTER)
  answer(OUTER, 0)
  expect(ask(OUTER)).toBe(BLOCK)
  expect(waits(OUTER)).toBe(true)
})

test.skipIf(core === Core.TYPESCRIPT)("an answer waits until the page has its core", () => {
  let isReady = false
  const { waiting, ask, answer, waits, woken } = scene({ isReady: () => isReady })
  expect(ask(OUTER)).toBe(BLOCK)
  answer(OUTER, LOST)
  waiting.answerAgain()
  expect([waits(OUTER), woken(), ask(OUTER)]).toEqual([true, 0, BLOCK])
  isReady = true
  waiting.answerAgain()
  expect([ask(OUTER), woken()]).toEqual([LOST, 1])
})
