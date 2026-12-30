/** What signals do to a call while the page brings what it needs, and while it waits for anything else. */
import { afterAll, expect, test } from "bun:test"
import { BLOCK, SignalInfo, Stat } from "../../../kernel/abi/calls.ts"
import { GOES_ON } from "../../../kernel/abi/imports.ts"
import { Jspi, jspiPlacement, parkPlacement, Restart } from "../../../kernel/abi/placement.ts"
import { Signal } from "../../../kernel/abi/wire.ts"
import { Disposition } from "../../../kernel/tables/process.ts"
import { AT_CWD, makeWorld, type World } from "../world.ts"
import { Core } from "../core/builds.ts"
import { chooseForFile } from "../scene.ts"

// This tries objects and calls that only the core in TypeScript has. The file goes with that one.
await chooseForFile(afterAll, Core.TYPESCRIPT)

const { INT, TERM, HUP, QUIT, CHLD, ALRM, WINCH, STOP, CONT } = Signal
const EINTR = 27
const DONE = 0
/** What the C library answers for a handler. */
const RAN = 1
const RESTARTS = RAN | 2

const stat = new Stat()
/** The page may know this name, and nobody else does. */
const askPage = ({ calls, seat }: World): number =>
  calls.stat(seat.proc, AT_CWD, "/open/coming", true, stat)
/** The same, and another program stops this one before it sleeps. */
const askAndStop = (world: World): number => {
  const answer = askPage(world)
  world.kernel.kill(world.seat.proc.pid, STOP)
  return answer
}
/** As a call does that needs what only the disk has. */
const askDisk = (): number => BLOCK

type Sleep = () => void
type Run = (call: WebAssembly.ImportValue) => Promise<unknown>
const PLACEMENTS = {
  "a stack that is put aside": ({ calls }: World, sleep: Sleep) => ({
    placement: jspiPlacement(calls, async () => sleep()),
    run: ((call) => Jspi.promising(call)()) as Run,
  }),
  "a Worker that stops": ({ calls }: World, sleep: Sleep) => ({
    placement: parkPlacement(calls, sleep),
    run: (async (call) => (call as () => unknown)()) as Run,
  }),
}
/** What a call answers that has to wait and gets `signal` then. What it waits for has come when the handler is over. */
async function waiting(
  place: (typeof PLACEMENTS)[keyof typeof PLACEMENTS],
  first: (world: World) => number,
  restart: Restart,
  signal: Signal,
  answer: number,
): Promise<unknown> {
  const world = makeWorld()
  const { calls, files, kernel, seat } = world
  const { slot, pid } = seat.proc
  files.awaitNames("/open")
  files.questions.tell = () => {}
  kernel.dispose(slot, signal, Disposition.Handle, false)
  seat.notes.push(calls.noteOf(seat))
  let isOver = false
  seat.dispatch = () => {
    isOver = true
    expect(calls.claim(seat.proc, new SignalInfo())).toBe(signal)
    return answer
  }
  const { placement, run } = place(world, () => {
    kernel.kill(pid, signal)
    kernel.kill(pid, CONT)
  })
  let triesAfter = 0
  const call = (): number => {
    if (!isOver) return first(world)
    triesAfter++
    return DONE
  }
  const waits = { ...GOES_ON, restart }
  const seldom = placement.plain(seat, call as unknown as WebAssembly.ImportValue, "", waits)
  const always = placement.blocking(seat, { ...waits, arity: 0, call })
  const answers = await run(restart === Restart.NOINTR ? seldom : always)
  expect(triesAfter).toBe(answers === DONE ? 1 : 0)
  return answers
}

for (const [how, place] of Object.entries(PLACEMENTS)) {
  for (const restart of [Restart.NOINTR, Restart.SYS, Restart.NOHAND]) {
    const kind = Restart[restart]
    for (const signal of [INT, TERM, HUP, QUIT])
      test(`${how}, ${kind}: ${Signal[signal]} ends a wait for the page, unless its handler restarts calls`, async () => {
        expect(await waiting(place, askPage, restart, signal, RAN)).toBe(EINTR)
        expect(await waiting(place, askPage, restart, signal, RESTARTS)).toBe(DONE)
      })
    for (const signal of [CHLD, ALRM, WINCH])
      test(`${how}, ${kind}: ${Signal[signal]} ends no wait for the page`, async () => {
        expect(await waiting(place, askPage, restart, signal, RAN)).toBe(DONE)
        expect(await waiting(place, askPage, restart, signal, RESTARTS)).toBe(DONE)
      })
  }
  test(`${how}: a program that was stopped in a wait for the page hears its signal by the same rule`, async () => {
    for (const restart of [Restart.NOINTR, Restart.SYS]) {
      expect(await waiting(place, askAndStop, restart, INT, RAN)).toBe(EINTR)
      expect(await waiting(place, askAndStop, restart, INT, RESTARTS)).toBe(DONE)
      expect(await waiting(place, askAndStop, restart, CHLD, RAN)).toBe(DONE)
    }
  })
  test(`${how}: any other wait keeps its own rule`, async () => {
    expect(await waiting(place, askDisk, Restart.NOINTR, INT, RAN)).toBe(DONE)
    expect(await waiting(place, askDisk, Restart.SYS, CHLD, RAN)).toBe(EINTR)
    expect(await waiting(place, askDisk, Restart.SYS, CHLD, RESTARTS)).toBe(DONE)
    expect(await waiting(place, askDisk, Restart.NOHAND, CHLD, RESTARTS)).toBe(EINTR)
  })
}

test("a call that asked the page and went on after all doesn't change the next wait", async () => {
  const world = makeWorld()
  const { calls, files, seat } = world
  files.awaitNames("/open")
  files.questions.tell = () => {}
  expect(askPage(world)).toBe(BLOCK)
  await files.put("/open/coming", new Uint8Array(3), 0o666)
  expect(askPage(world)).toBe(0)
  expect(calls.takeAskedPage(seat.proc)).toBe(false)
})
test("the answer is for one wait of the process that asked", () => {
  const world = makeWorld()
  const { calls, files, seat } = world
  files.awaitNames("/open")
  files.questions.tell = () => {}
  expect(askPage(world)).toBe(BLOCK)
  expect(calls.takeAskedPage(seat.proc)).toBe(true)
  expect(calls.takeAskedPage(seat.proc)).toBe(false)
})
