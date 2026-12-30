import { expect, test } from "bun:test"
import { NetErrno } from "../../../kernel/tables/sockets.ts"
import { Errno, PAGE_OWNER, PIPE_BUF } from "../../../kernel/tables/layout.ts"
import { Head, IS_RETIRED, LOCK_WAITERS } from "../../../kernel/tables/store.ts"
import { SharedLock } from "../../kernel/core.ts"
import {
  type Case,
  caseOf,
  judge,
  PropertyLedger,
  ThreadRunner,
  type ThreadSuite,
} from "../engine.ts"
import { LockOrders, type Script } from "../lock/lock-orders.ts"
import { LockProperty } from "../lock/properties.ts"
import { LockRules } from "../lock/rules.ts"
import { AT, storeWords } from "../lock/tables.ts"
import { Seen } from "../lock/watch.ts"
import { N as Fast, pageOf } from "../parts/fast/plan.ts"
import { Called } from "../parts/calls.ts"
import { Shut } from "../parts/socket/model.ts"
import { Do, MOST_CONNECTIONS, N as Socket, Saw, type SocketPlan } from "../parts/socket/plan.ts"
import { SocketProperty } from "../parts/socket/properties.ts"
import { Changed } from "../parts/terminal/changed.ts"
import { SOON } from "../parts/terminal/idle.ts"
import { News } from "../parts/terminal/news.ts"
import { TerminalProperty } from "../parts/terminal/properties.ts"
import { actorFor, N as Terminal, PAGE, shellOf } from "../parts/terminal/plan.ts"
import { HANG_MS } from "../seed-tests.ts"
import { Happened } from "../threads.ts"
import { keepsWhatItWaitedFor } from "./planted.ts"
import { fastCallsInRust, socketInRust, terminalInRust } from "./suites.ts"

async function withRunner<Plan>(
  suite: ThreadSuite<Plan>,
  run: (runner: ThreadRunner<Plan>) => void,
): Promise<void> {
  const runner = await ThreadRunner.open(suite)
  try {
    run(runner)
  } finally {
    runner.close()
  }
}

function checked<Plan>({ lab }: ThreadRunner<Plan>, one: Case<Plan>) {
  const outcome = lab.run(one)
  expect(judge(lab, outcome).violation).toBeUndefined()
  return outcome
}

const cuts = [
  { seed: 0x088ffb0b201e7416n, actor: 1, waiters: 0 },
  { seed: 0x088ffb0b201ed538n, actor: 2, waiters: LOCK_WAITERS },
]

test.each(cuts)(
  "a retired holder is cut off after shutdown ($seed)",
  ({ seed, actor, waiters }) =>
    withRunner(fastCallsInRust, (runner) => {
      const one = caseOf(fastCallsInRust, seed)
      const { notes, memories, plan } = checked(runner, one)
      const rules = new PropertyLedger()
      const lock = new LockRules(rules, pageOf(plan))
      for (const note of notes) lock.add(note)
      expect(lock.owners).toMatchObject({ holder: actor, isStopped: true, wasCutOff: true })
      expect(lock.owners.isGone(actor)).toBe(false)
      expect(notes).toContainEqual(expect.objectContaining({ actor, kind: Happened.CUT_OFF, a: 0 }))
      expect(notes).toContainEqual(expect.objectContaining({ actor, kind: Fast.STOPPED }))
      const words = storeWords(memories[0]!)
      expect(words[Head.LOCK]).toBe((actor + 1) | waiters)
      expect(words[Head.UNDO]).toBe(0)
      const page = new SharedLock(words, PAGE_OWNER + 1)
      page.mayPark = false
      page.take()
      expect(page.held()).toBe(true)
      page.drop()
      expect(words[Head.LOCK]).toBe(0)
      checked(runner, { ...one, plan: { ...plan, cut: undefined } })
    }),
  HANG_MS,
)

test(
  "without a cut, skipping the retired holder's release leaves the lock taken",
  () =>
    withRunner(
      { ...fastCallsInRust, changes: fastCallsInRust.changes.concat(keepsWhatItWaitedFor) },
      (runner) => {
        for (const { seed } of cuts) {
          const one = caseOf(fastCallsInRust, seed)
          const report = runner.runCase(seed, { ...one, plan: { ...one.plan, cut: undefined } })
          expect(report.violation?.property).toBe(LockProperty.FREE)
        }
      },
    ),
  HANG_MS,
)

test("the cut belongs only to this acquisition after retirement and only excuses shutdown", () => {
  const worker = 0
  const page = 1
  const owner = worker + 1
  const note = (actor: number, kind: number, a = 0, b = 0) => ({
    actor,
    kind,
    a,
    b,
    d: 0,
    at: 0,
    step: 0,
  })
  const mark = note(page, Seen.MARK, owner, IS_RETIRED)
  const win = note(worker, Seen.LOCK, 0, owner)
  const cut = note(worker, Happened.CUT_OFF)
  const drop = note(worker, Seen.LOCK, owner)
  const wait = note(page, Seen.LOCK, owner, owner | LOCK_WAITERS)
  function failure(shutdown: boolean, ...notes: ReturnType<typeof note>[]) {
    const rules = new PropertyLedger()
    const lock = new LockRules(rules, page)
    for (const event of notes) lock.add(event)
    lock.end(shutdown)
    return rules.violation?.property
  }
  expect(failure(true, mark, win, cut, wait)).toBeUndefined()
  expect(failure(false, mark, win, cut)).toBe(LockProperty.FREE)
  expect(failure(true, win, cut)).toBe(LockProperty.FREE)
  expect(failure(true, win, mark, cut)).toBe(LockProperty.FREE)
  expect(failure(true, mark, win, cut, drop, win)).toBe(LockProperty.FREE)
  expect(failure(true, mark, win, note(page, Happened.CUT_OFF))).toBe(LockProperty.FREE)
})

test(
  "a socket read returns EOF before close posts a reset",
  () =>
    withRunner(socketInRust, (runner) => {
      const { notes } = checked(runner, caseOf(socketInRust, 0x088ffb0b201e841cn))
      expect(notes).toContainEqual(expect.objectContaining({ actor: 2, kind: Socket.GOT, a: 0 }))
    }),
  HANG_MS,
)

const [SERVER, CLIENT] = [0, 1] as const
const unread: SocketPlan = {
  isChecked: false,
  isLocal: true,
  backlog: 0,
  listenerTries: false,
  free: AT.blocks,
  connections: MOST_CONNECTIONS,
  servers: [{ sides: [{ tries: false, steps: [[Do.SHUT, Shut.BOTH]] }] }],
  clients: [
    [
      {
        tries: false,
        steps: [
          [Do.WRITE, PIPE_BUF - 1],
          [Do.READ, 1],
          [Do.WRITE, 1],
          [Do.READ, 1],
          [Do.READ, 1],
        ],
      },
    ],
  ],
}

class CloseDuringRead extends LockOrders<SocketPlan> {
  /** The client sleeps first. Let the server run through close, then repeat with a switch after shutdown. */
  checkBoth(): void {
    const reset = -NetErrno.CONNRESET
    this.checkAnswers([], [reset, 0, 0])
    const shut = this.noted(SERVER, Socket.SHUT)!
    const closedFirst = this.noted(SERVER, Socket.CLOSED)!
    expect(closedFirst.step).toBeLessThan(this.takes(CLIENT, shut.step)!.step)
    const retry: Script = [[SERVER, this.accessesOf(SERVER, shut.step)[0]!.own, CLIENT]]
    this.look(retry)
    // After the retry has unlocked, give the server the turn before the client takes the lock for cleanup.
    const decided = this.givesBack(CLIENT, shut.step)!
    const cleanup = this.takes(CLIENT, decided.step)!
    this.checkAnswers(retry.concat([[CLIENT, cleanup.own, SERVER]]), [0, reset, 0])
    const got = this.noted(CLIENT, Socket.GOT)!
    const closed = this.noted(SERVER, Socket.CLOSED)!
    expect(got.step).toBeLessThan(closed.step)
    expect(this.noted(CLIENT, Saw.COMMIT, got.step)!.step).toBeGreaterThan(closed.step)
  }
  private checkAnswers(script: Script, expected: readonly number[]): void {
    const outcome = this.look(script)
    expect(judge(this.runner.lab, outcome).violation).toBeUndefined()
    const reads = this.noted(CLIENT, Socket.READS)!
    expect(this.noted(CLIENT, Called.SLEEPS, reads.step)!.step).toBeLessThan(
      this.noted(SERVER, Socket.SHUT)!.step,
    )
    expect(this.noted(CLIENT, Socket.WROTE, reads.step)!.a).toBe(-Errno.PIPE)
    const answers: readonly number[] = this.notes
      .filter(({ actor, kind }) => actor === CLIENT && kind === Socket.GOT)
      .map(({ a }) => a)
    expect(answers).toEqual(expected)
    // If the driver reported the opposite answer, the model must reject it in either order.
    const first = this.noted(CLIENT, Socket.GOT)!
    const wrong = { ...first, a: first.a === 0 ? -NetErrno.CONNRESET : 0 }
    const notes = outcome.notes.map((note) => (note === first ? wrong : note))
    const { violation } = judge(this.runner.lab, { ...outcome, notes })
    expect(violation?.property).toBe(SocketProperty.ANSWERS)
  }
}

test(
  "only the first read decided after close consumes the reset",
  () =>
    withRunner(socketInRust, (runner) =>
      new CloseDuringRead(runner, socketInRust, unread, CLIENT).checkBoth(),
    ),
  HANG_MS,
)

test(
  "the shell holds the lock during cleanup between two complete lines",
  () =>
    withRunner(terminalInRust, (runner) => {
      const { notes, plan } = checked(runner, caseOf(terminalInRust, 0x088ffb0b201e5636n))
      const reader = actorFor(plan.writers.length)
      const shell = actorFor(shellOf(plan))
      const lines = notes.filter(({ actor, kind }) => actor === reader && kind === Terminal.GOT)
      expect(lines.slice(0, 2).map(({ a, b }) => [a, b])).toEqual([
        [41, 0],
        [41, 0],
      ])
      const [first, second] = lines
      const start = first!.step
      const held = notes.findLast(
        ({ actor, kind, step }) => actor === shell && kind === Happened.HELD && step < start,
      )!
      expect(held.at + held.a).toBeGreaterThan(first!.at)
      const next = notes.find(
        ({ actor, kind, step }) => actor === reader && kind === Terminal.READS && step > start,
      )!
      expect(next.step).toBeLessThan(second!.step)
      const between = notes.filter(({ step }) => step > start && step < next.step)
      expect(between).toContainEqual(expect.objectContaining({ actor: reader, kind: Seen.SLEEPS }))
      expect(between).toContainEqual(expect.objectContaining({ actor: shell, kind: Seen.WAKES }))
    }),
  HANG_MS,
)

test.each([Terminal.GOT, Terminal.READ_ENDS])(
  "terminal cleanup after %i needs no input wake, but the next timed wait does",
  (kind) => {
    const rules = new PropertyLedger()
    const news = new News(rules, 0)
    const a = kind === Terminal.GOT ? 1 : 0
    const returned = { actor: actorFor(0), kind, a, b: 0, d: 0, step: 0, at: 0 }
    const retry = { ...returned, kind: Terminal.READS, at: SOON + 1 }
    news.waits()
    news.comes(new Changed(PAGE, 0, 0, new Map()))
    news.add(returned)
    news.tries(retry, false)
    expect(rules.violation).toBeUndefined()
    news.waits()
    news.comes(new Changed(PAGE, 0, retry.at, new Map()))
    news.tries({ ...retry, at: retry.at * 2 }, true)
    expect(rules.violation?.property).toBe(TerminalProperty.GOES_ON)
  },
)
