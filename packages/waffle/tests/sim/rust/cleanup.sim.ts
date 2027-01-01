import { expect, test } from "bun:test"
import { NetErrno } from "../../../kernel/tables/sockets.ts"
import { Errno, PAGE_OWNER, PIPE_BUF } from "../../../kernel/tables/layout.ts"
import { Head, IS_RETIRED, LOCK_WAITERS } from "../../../kernel/tables/store.ts"
import { SharedLock } from "../../../kernel/tables/shared-lock.ts"
import { type Case, judge, PropertyLedger, ThreadRunner, type ThreadSuite } from "../engine.ts"
import { LockOrders, type Script } from "../lock/lock-orders.ts"
import { LockProperty } from "../lock/properties.ts"
import { LockRules } from "../lock/rules.ts"
import { AT, storeWords } from "../lock/tables.ts"
import { Seen } from "../lock/watch.ts"
import { N as Fast, pageOf, VICTIM } from "../parts/fast/plan.ts"
import { Called } from "../parts/calls.ts"
import { Shut } from "../parts/socket/model.ts"
import { Do, MOST_CONNECTIONS, N as Socket, Saw, type SocketPlan } from "../parts/socket/plan.ts"
import { SocketProperty } from "../parts/socket/properties.ts"
import { idleAt, SOON } from "../parts/terminal/idle.ts"
import { News } from "../parts/terminal/news.ts"
import { testDroppedLine } from "../parts/terminal/dropped-line-tests.ts"
import { testLastNote } from "../parts/terminal/last-note-tests.ts"
import { testLateWakes } from "../parts/terminal/late-wake-tests.ts"
import { testOwedWakes } from "../parts/terminal/owed-tests.ts"
import { TerminalProperty } from "../parts/terminal/properties.ts"
import { actorFor, N as Terminal, PAGE, Saw as Read } from "../parts/terminal/plan.ts"
import { HANG_MS } from "../seed-tests.ts"
import { Happened } from "../threads.ts"
import { CutAfterShutdown, HeldDuringCleanup, LETTERS, READER, SHELL } from "./cleanup-orders.ts"
import { keepsRetiredLock, keepsWhatItWaitedFor } from "./planted.ts"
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
  { waiters: 0, orders: CutAfterShutdown.alone },
  { waiters: LOCK_WAITERS, orders: CutAfterShutdown.besideAnother },
]

test.each(cuts)(
  "a retired holder is cut off after shutdown, with $waiters beside its number in the lock",
  ({ waiters, orders }) =>
    withRunner(fastCallsInRust, (runner) => {
      const order = orders(runner, fastCallsInRust)
      checked(runner, order.uncut())
      const { notes, memories, plan } = checked(runner, order.cut())
      const rules = new PropertyLedger()
      const lock = new LockRules(rules, pageOf(plan))
      for (const note of notes) lock.add(note)
      expect(lock.owners).toMatchObject({ holder: VICTIM, isStopped: true, wasCutOff: true })
      expect(lock.owners.isGone(VICTIM)).toBe(false)
      const givenUp = notes.find(({ kind }) => kind === (Fast.GIVEN_UP as number))!
      const won = notes.find(
        ({ actor, kind, step }) =>
          actor === VICTIM && kind === (Seen.LOCK as number) && step > givenUp.step,
      )!
      expect(won).toMatchObject({ a: 0, b: VICTIM + 1 })
      const after = notes.filter(({ actor, step }) => actor === VICTIM && step > won.step)
      expect(after[0]).toMatchObject({ kind: Happened.CUT_OFF, a: 0 })
      expect(after).toContainEqual(expect.objectContaining({ kind: Fast.STOPPED }))
      const words = storeWords(memories[0]!)
      expect(words[Head.LOCK]).toBe((VICTIM + 1) | waiters)
      expect(words[Head.UNDO]).toBe(0)
      const page = new SharedLock(words, PAGE_OWNER + 1)
      page.mayPark = false
      page.take()
      expect(page.held()).toBe(true)
      page.drop()
      expect(words[Head.LOCK]).toBe(0)
    }),
  HANG_MS,
)

const keepsLock = { ...fastCallsInRust, changes: fastCallsInRust.changes.concat(keepsRetiredLock) }
test.each([
  { suite: fastCallsInRust, releases: true },
  { suite: keepsLock, releases: false },
])(
  "a Worker ended after its last win finishes cleanup (releases the lock: $releases)",
  ({ suite, releases }) =>
    withRunner(suite, (runner) => {
      const one = CutAfterShutdown.alone(runner, suite).ended()
      const outcome = runner.lab.run(one)
      const kinds = outcome.notes.filter(({ actor }) => actor === VICTIM).map(({ kind }) => kind)
      expect(kinds).toContain(Happened.CUT_OFF)
      expect(kinds).toContain(Fast.TIDIED)
      expect(kinds).toContain(Happened.DIED)
      const { violation } = judge(runner.lab, outcome)
      if (releases) expect(violation).toBeUndefined()
      else expect(violation?.property).toBe(LockProperty.FREE)
    }),
  HANG_MS,
)

test(
  "without a cut, skipping the retired holder's release leaves the lock taken",
  () => {
    const suite = {
      ...fastCallsInRust,
      changes: fastCallsInRust.changes.concat(keepsWhatItWaitedFor),
    }
    return withRunner(suite, (runner) => {
      for (const { orders } of cuts) {
        const { violation } = judge(runner.lab, runner.lab.run(orders(runner, suite).uncut()))
        expect(violation?.property).toBe(LockProperty.FREE)
      }
    })
  },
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
      const { one, unlocked } = new HeldDuringCleanup(runner, terminalInRust).order()
      const { notes } = checked(runner, one)
      const of = (who: number, kind: number) =>
        notes.filter(({ actor, kind: its }) => actor === who && its === kind)
      const line = expect.objectContaining({ a: LETTERS + 1, b: 0 })
      const lines = of(READER, Terminal.GOT)
      expect(lines).toEqual([line, line])
      const [first, second] = lines
      const next = of(READER, Terminal.READS).find(({ step }) => step > first!.step)!
      expect(next.step).toBeLessThan(second!.step)
      // The next line is there when the reader has taken the first one, and has not said so yet.
      const comes = of(PAGE, Read.EDIT).find(({ step }) => step > unlocked)!
      expect(comes.step).toBeLessThan(first!.step)
      const [held] = of(SHELL, Happened.HELD)
      expect(held!.step).toBeGreaterThan(comes.step)
      expect(held!.step).toBeLessThan(first!.step)
      const between = notes.filter(({ step }) => step > first!.step && step < next.step)
      const sleeps = between.find(
        ({ actor, kind }) => actor === READER && kind === (Seen.SLEEPS as number),
      )!
      const wakes = between.find(
        ({ actor, kind }) => actor === SHELL && kind === (Seen.WAKES as number),
      )!
      expect(sleeps.step).toBeLessThan(wakes.step)
      expect(wakes.b).toBe(1 << READER)
      // Long enough for the rule to complain, if it still counted that against whoever has to wake the reader.
      expect(idleAt(wakes) - idleAt(sleeps)).toBeGreaterThan(SOON)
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
    news.waits(false, returned)
    news.comes(PAGE)
    news.add(returned)
    news.add(retry)
    news.tries(retry, false)
    expect(rules.violation).toBeUndefined()
    news.waits(false, retry)
    news.add({ ...retry, kind: Called.SLEEPS })
    news.comes(PAGE)
    const late = { ...retry, at: retry.at * 2 }
    news.add(late)
    news.tries(late, true)
    expect(rules.violation?.property).toBe(TerminalProperty.GOES_ON)
  },
)

testDroppedLine(terminalInRust)
testLateWakes(terminalInRust)
testOwedWakes(terminalInRust)
testLastNote(terminalInRust)
