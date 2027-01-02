/** A sibling gets the imports during each sleep and between a handler and its caller. */
import { expect, test } from "bun:test"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import {
  Jspi,
  jspiPlacement,
  newSeat,
  promisedWaits,
  Restart,
} from "../../../kernel/abi/placement.ts"

const CALLER = 1
const SIBLING = 2
const RAN = 1
const CUT = -1
const spec = { restart: Restart.SYS, arity: 0, interrupted: () => CUT }

/** Only the identity changes here. The notes record which thread's call was put aside or ended. */
function together() {
  const seat = newSeat<number>(CALLER)
  function select(proc: number): undefined {
    seat.proc = proc
    seat.enter = () => select(proc)
    return undefined
  }
  select(CALLER)
  const sibling = () => select(SIBLING)
  const notes = { saved: 0, restored: 0, left: 0 }
  seat.notes.push({
    putAside() {
      notes.saved = seat.proc
      return () => {
        notes.restored = seat.proc
        queueMicrotask(sibling)
      }
    },
    forget() {},
    leave() {
      notes.left = seat.proc
    },
  })
  const signal = { due: false, charged: 0 }
  seat.dispatch = async () => {
    signal.due = false
    sibling()
    return RAN
  }
  const calls = {
    gone: () => false,
    spent: () => false,
    deliverable: (proc: number) => proc === CALLER && signal.due,
    tick(proc: number) {
      signal.charged = proc
      return BLOCK
    },
  }
  const wait = async () => sibling()
  return { seat, sibling, notes, signal, calls, wait }
}

test("a call that holds signals back starts and retries for the thread that handled them", async () => {
  const { seat, sibling, notes, signal, calls, wait } = together()
  signal.due = true
  const asked: number[] = []
  const takeAskedPage = (proc: number) => {
    asked.push(proc)
    return false
  }
  const { whole } = promisedWaits({ ...calls, spent: () => true, takeAskedPage }, wait)
  const tries: number[] = []
  const call = () => {
    tries.push(seat.proc)
    queueMicrotask(sibling)
    return tries.length === 1 ? BLOCK : seat.proc
  }
  const holdsBack = () => signal.due
  const result = await whole(seat, { ...spec, call, holdsBack }, 0, 0, 0, 0, 0)
  expect(result).toBe(CALLER)
  expect(tries).toEqual([CALLER, CALLER])
  expect(asked).toEqual(tries)
  expect([notes.saved, signal.charged, notes.restored]).toEqual([CALLER, CALLER, CALLER])
})

test("a handler after a spent turn and the settled answer both belong to the caller", async () => {
  const { seat, signal, calls, wait } = together()
  signal.due = true
  const { finish } = promisedWaits({ ...calls, spent: () => true }, wait)
  const call = () => CUT
  const settled = () => seat.proc
  expect(await finish(seat, { ...spec, call, settled }, 0, 0, 0, 0, 0, 0)).toBe(CALLER)
  expect(signal.charged).toBe(CALLER)
})

test("a stopped bridge call resumes with the caller's pending signal", async () => {
  const { seat, signal, calls, wait } = together()
  const { again } = promisedWaits({ ...calls, isStopped: () => true }, wait)
  const left = seat.bridge
  left.isLeft = true
  signal.due = true
  const waits = { ...spec, left, interrupted: () => seat.proc }
  expect(await again(seat, waits)).toBe(CALLER)
  expect(left.isLeft).toBe(false)
})

for (const bridge of [false, true])
  test(`a handler that throws restores and clears its own ${bridge ? "bridge" : "blocking"} call`, async () => {
    const { seat, sibling, notes, signal, calls, wait } = together()
    const { finish, again } = promisedWaits(calls, wait)
    const jump = new Error("handler left")
    signal.due = true
    seat.dispatch = async () => {
      sibling()
      throw jump
    }
    const blocking = { ...spec, call: () => BLOCK }
    const result = bridge ? again(seat, spec) : finish(seat, blocking, BLOCK, 0, 0, 0, 0, 0)
    await expect(result).rejects.toBe(jump)
    expect([notes.restored, notes.left]).toEqual([CALLER, CALLER])
  })

test("a call on a separate stack starts, finishes and unwinds on its own thread", async () => {
  const { seat, sibling, notes, calls, wait } = together()
  const { blocking } = jspiPlacement(calls, wait)
  const failure = new WebAssembly.Exception(new WebAssembly.Tag({ parameters: [] }), [])
  const apart = async (fails: number) => {
    const caller = seat.proc
    sibling()
    if (fails) throw failure
    return caller
  }
  const settled = (result: number) => (result === seat.proc ? result : CUT)
  const run = Jspi.promising(blocking(seat, { ...spec, arity: 1, call: () => CUT, apart, settled }))
  const answer = run(0)
  sibling()
  expect(await answer).toBe(CALLER)
  const fails = run(1)
  sibling()
  await expect(fails).rejects.toBe(failure)
  expect(notes.left).toBe(CALLER)
})
