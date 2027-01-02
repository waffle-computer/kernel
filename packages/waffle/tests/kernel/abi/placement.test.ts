import { describe, expect, test } from "bun:test"
import { BLOCK, type Calls, GONE } from "../../../kernel/abi/calls.ts"
import {
  type BlockingImport,
  causeOf,
  Jspi,
  jspiPlacement,
  newSeat,
  parkPlacement,
  Restart,
} from "../../../kernel/abi/placement.ts"
import { SLOW } from "../../../kernel/abi/gate.ts"
import { LEAVE } from "../../../kernel/abi/trap.ts"

interface Proc {
  readonly name: string
  wake?: () => void
}
const never = (): number => {
  throw new Error("no handler ran")
}
/** As much of a kernel as programs need that wait and get no signals. */
const quiet = {
  gone: () => false,
  spent: () => false,
  deliverable: () => false,
  tick: () => 0,
} as unknown as Calls<Proc>
/** What `__waffle_signal_dispatch` answers after a handler without `SA_RESTART`. */
const RAN = 1
/** The same when the thread is to be cancelled. */
const NO_RESTART = 4
/** Like `quiet`, with one signal that is due. The handler takes it. */
function oneSignal(proc: Proc, isSpent = false) {
  const signal = { isDue: true, handled: 0 }
  const seat = newSeat(proc)
  seat.dispatch = async () => {
    signal.isDue = false
    signal.handled++
    return RAN
  }
  const calls = { ...quiet, spent: () => isSpent, deliverable: () => signal.isDue } as Calls<Proc>
  return { signal, seat, calls }
}
const atOnce = async (): Promise<void> => {}
const waiting = (p: Proc): Promise<void> => new Promise((resolve) => void (p.wake = resolve))
/** Waits once, and then answers with the program's own number and the arguments. */
function once(base: number, more: Partial<BlockingImport> = {}): BlockingImport {
  let asked = 0
  const call = (a: number, b: number): number => (asked++ === 0 ? BLOCK : base + a * 10 + b)
  return { arity: 2, restart: Restart.NOINTR, interrupted: never, call, ...more }
}
/** A program that makes one call. */
const run = (call: WebAssembly.ImportValue): ((...args: unknown[]) => unknown) =>
  Jspi.promising(call) as (...args: unknown[]) => unknown

test("programs that wait at the same time each get the rest of their own call", async () => {
  const placement = jspiPlacement<Proc>(quiet, waiting)
  const procs: readonly Proc[] = [{ name: "a" }, { name: "b" }, { name: "c" }]
  const results = procs.map((proc, i) =>
    run(placement.blocking(newSeat(proc), once(1000 * i)))(i, 7),
  )
  for (const { wake } of procs.toReversed()) wake!()
  expect(await Promise.all(results)).toEqual([7, 1017, 2027])
})

test("a call with a 64-bit argument waits like any other", async () => {
  const placement = jspiPlacement<Proc>(quiet, waiting)
  const proc: Proc = { name: "a" }
  const result = run(placement.blocking(newSeat(proc), once(5, { signature: "nf" })))(3n, 4n)
  proc.wake!()
  expect(await result).toBe(39)
})

test("a program with a signal that is due runs its handler before it leaves", async () => {
  const { signal, seat, calls } = oneSignal({ name: "a" })
  let handled = -1
  const exit: BlockingImport = {
    arity: 1,
    restart: Restart.NOINTR,
    interrupted: never,
    holdsBack: () => signal.isDue,
    isVoid: true,
    call: () => {
      handled = signal.handled
      return GONE
    },
  }
  const leaves = run(jspiPlacement<Proc>(calls, atOnce).blocking(seat, exit))(0)
  await expect(leaves).rejects.toBe(LEAVE)
  expect(handled).toBe(1)
})

test("a call that seldom waits is made again after its wait", async () => {
  const placement = jspiPlacement<Proc>(quiet, waiting, 256)
  const [one, other]: Proc[] = [{ name: "a" }, { name: "b" }]
  const waits = { restart: Restart.NOINTR, interrupted: never }
  const [first, second] = [one!, other!].map((proc, i) =>
    run(placement.plain(newSeat(proc), once(100 * i).call as never, "ii", waits))(1, 2),
  )
  other!.wake!()
  one!.wake!()
  expect(await Promise.all([first, second])).toEqual([12, 112])
})

test("a handler runs before a call that would hold its signal back, and the call is made once", async () => {
  const { signal, seat, calls } = oneSignal({ name: "a" })
  const handledBefore: number[] = []
  const spec: BlockingImport = {
    ...once(0),
    call: () => handledBefore.push(signal.handled),
    holdsBack: () => signal.isDue,
  }
  expect(await run(jspiPlacement<Proc>(calls, atOnce).blocking(seat, spec))(0, 0)).toBe(1)
  expect(handledBefore).toEqual([1])
})

test("a stopped program runs its handler before such a call, also when it is stopped once more meanwhile", async () => {
  const { signal, seat, calls } = oneSignal({ name: "a" })
  const handledBefore: number[] = []
  let [isStopped, comesAgain, waits] = [true, true, 0]
  const stopped: Calls<Proc> = {
    ...calls,
    spent: () => isStopped,
    deliverable() {
      isStopped ||= comesAgain
      comesAgain = false
      return !isStopped && signal.isDue
    },
  }
  async function goesOn(): Promise<void> {
    waits++
    isStopped = false
  }
  const spec: BlockingImport = {
    ...once(0),
    call: () => handledBefore.push(signal.handled),
    holdsBack: () => isStopped || signal.isDue,
  }
  expect(await run(jspiPlacement<Proc>(stopped, goesOn).blocking(seat, spec))(0, 0)).toBe(1)
  expect(handledBefore).toEqual([1])
  expect(waits).toBe(2)
})

test("a program that leaves its signal where it is still makes such a call", async () => {
  const { signal, seat, calls } = oneSignal({ name: "a" })
  seat.dispatch = async () => 0
  const spec: BlockingImport = { ...once(0), call: () => 5, holdsBack: () => signal.isDue }
  expect(await run(jspiPlacement<Proc>(calls, atOnce).blocking(seat, spec))(0, 0)).toBe(5)
})

test("a wait does not begin after a handler that lets no call go on", async () => {
  const { signal, seat, calls } = oneSignal({ name: "a" })
  const handler = seat.dispatch!
  seat.dispatch = async () => (await handler()) | NO_RESTART
  const spec: BlockingImport = {
    ...once(0, { restart: Restart.NOHAND, interrupted: () => CUT, call: never }),
    holdsBack: () => signal.isDue,
  }
  expect(await run(jspiPlacement<Proc>(calls, atOnce).blocking(seat, spec))(0, 0)).toBe(CUT)
})

test("a call that is done at once needs no stack that can be put aside", () => {
  const placement = jspiPlacement<Proc>(quiet, waiting)
  const spec: BlockingImport = { ...once(0), call: (a, b) => a + b }
  const call = placement.blocking(newSeat({ name: "a" }), spec) as unknown as typeof spec.call
  expect(call(2, 3, 0, 0, 0)).toBe(5)
})

describe("a call that runs apart", () => {
  const apartWith = (answer: () => Promise<number>): BlockingImport => ({
    arity: 1,
    restart: Restart.NOINTR,
    interrupted: never,
    call: never,
    apart: answer,
  })
  test("begins only once its program has been put aside, and gets the argument", async () => {
    const steps: string[] = []
    const seat = newSeat<Proc>({ name: "a" })
    const answer = async (a?: number): Promise<number> => {
      steps.push("call")
      return a! + 1
    }
    const result = run(jspiPlacement<Proc>(quiet, atOnce).blocking(seat, apartWith(answer)))(41)
    steps.push("aside")
    expect(await result).toBe(42)
    expect(steps).toEqual(["aside", "call"])
  })
  test("ends with its program", async () => {
    const { blocking } = jspiPlacement<Proc>(quiet, atOnce)
    const seat = newSeat<Proc>({ name: "a" })
    const leaves = run(
      blocking(
        seat,
        apartWith(async () => GONE),
      ),
    )(0)
    await expect(leaves).rejects.toBe(LEAVE)
  })
  test("leaves nothing of itself when it fails", async () => {
    const seat = newSeat<Proc>({ name: "a" })
    const left: string[] = []
    const [forget, leave] = ["forget", "leave"].map((name) => () => void left.push(name))
    seat.notes.push({ putAside: () => () => {}, forget: forget!, leave: leave! })
    const failure = new Error("no kernel should fail")
    const { blocking } = jspiPlacement<Proc>(quiet, atOnce)
    const fails = run(
      blocking(
        seat,
        apartWith(() => Promise.reject(failure)),
      ),
    )(0)
    const thrown = await Promise.resolve(fails).catch((error: unknown) => error)
    expect(causeOf(seat, thrown)).toBe(failure)
    expect(left).toEqual(["forget", "leave"])
  })
  test("runs the handler of a signal that came meanwhile, and keeps its answer", async () => {
    const { signal, seat, calls } = oneSignal({ name: "a" })
    const { blocking } = jspiPlacement<Proc>(calls, atOnce)
    let handled = -1
    const answer = async (): Promise<number> => {
      handled = signal.handled
      return 7
    }
    expect(await run(blocking(seat, apartWith(answer)))(0)).toBe(7)
    expect([handled, signal.handled]).toEqual([0, 1])
  })
})

test("a handler ends a call that seldom waits, and one that may be made again goes on", async () => {
  const CUT = -27
  const results = [Restart.SYS, Restart.NOINTR].map((restart) => {
    const { seat, calls } = oneSignal({ name: "a" })
    const placement = jspiPlacement<Proc>(calls, atOnce, 256)
    const waits = { restart, interrupted: () => CUT }
    return run(placement.plain(seat, once(100).call as never, "ii", waits))(1, 2)
  })
  expect(await Promise.all(results)).toEqual([CUT, 112])
})

test("a call that was woken gets its result, and the handler of a signal that came meanwhile runs after it", async () => {
  const proc: Proc = { name: "a" }
  const { signal, seat, calls } = oneSignal(proc)
  signal.isDue = false
  const placement = jspiPlacement<Proc>(calls, waiting, 256)
  const spec = once(100, { restart: Restart.NOHAND })
  const result = run(placement.blocking(seat, spec))(1, 2)
  signal.isDue = true
  proc.wake!()
  expect(await result).toBe(112)
  expect(signal.handled).toBe(1)
})

for (const isSeldom of [false, true])
  test(`others get a turn when a call that ${isSeldom ? "seldom " : ""}waits can't run its handler yet`, async () => {
    const { seat, calls } = oneSignal({ name: "a" })
    let [asked, isOver] = [0, false]
    seat.dispatch = async () => {
      if (++asked > 9) throw new Error("the others get no turn")
      return 0
    }
    const wait = async (): Promise<void> => void (isOver = true)
    // Its turn is over.
    const tick = (): number => (isOver ? 0 : BLOCK)
    const placement = jspiPlacement<Proc>({ ...calls, tick }, wait, 256)
    const call = (): number => (isOver ? 5 : BLOCK)
    const waits = { restart: Restart.NOINTR, interrupted: never }
    const made = isSeldom
      ? placement.plain(seat, call as never, "ii", waits)
      : placement.blocking(seat, { arity: 2, call, ...waits })
    expect(await run(made)(0, 0)).toBe(5)
  })

for (const isSpent of [false, true])
  test(`a quiet call leaves the signal for later, ${isSpent ? "after a turn of others" : "at once"}`, async () => {
    const { signal, seat, calls } = oneSignal({ name: "a" }, isSpent)
    const spec: BlockingImport = {
      ...once(0),
      call: (a, b) => a + b,
      isQuiet: (a) => a === 2,
    }
    const call = run(jspiPlacement<Proc>(calls, atOnce).blocking(seat, spec))
    expect(await call(2, 3)).toBe(5)
    expect(signal.handled).toBe(0)
    expect(await call(1, 3)).toBe(4)
    expect(signal.handled).toBe(1)
  })

/** From the wait `from` on, a signal is due that nobody takes. `dispatch` is the program's dispatcher. After `most` waits the program is gone. In the first `stopped` waits somebody stops it. */
function untaken(dispatch?: () => number, from = 0, most = Infinity, stopped = 0) {
  const did = { asked: 0, waits: 0, ticks: 0 }
  const seat = newSeat<Proc>({ name: "a" })
  if (dispatch)
    seat.dispatch = () => {
      did.asked++
      return dispatch()
    }
  const calls = {
    ...quiet,
    deliverable: () => did.waits >= from,
    gone: () => did.waits >= most,
    stops: () => Math.min(did.waits, stopped),
    tick() {
      did.ticks++
      return 0
    },
  } as unknown as Calls<Proc>
  const placement = jspiPlacement<Proc>(calls, async () => void did.waits++)
  const parked = parkPlacement<Proc>(calls, () => void did.waits++)
  return { did, seat, placements: { placement, parked } }
}
/** The call is made once more before it waits, because what it waits for may have come while the program was asked. */
function twice(more: Partial<BlockingImport> = {}): BlockingImport {
  let asked = 0
  return once(0, { call: () => (asked++ < 2 ? BLOCK : 5), ...more })
}
const CUT = -27
const NEVER_ENDS = { restart: Restart.NOINTR, interrupted: never }
const leaves = (): number => 0
/** What a program does in a call that seldom waits and says when another one begins, one after the other. The call waits twice. */
function noted(kind: "placement" | "parked", dispatch: (asked: number) => number) {
  const did: string[] = []
  const times = (what: string): number => did.filter((each) => each === what).length
  const signal = {
    isDue: false,
    isStopped: false,
    /** After a look that has found none. */
    whenNone(_asked: number): void {},
    whenCalled(_calls: number): void {},
    whenAsleep(): void {},
  }
  const seat = newSeat<Proc>({ name: "a" })
  seat.dispatch = () => {
    did.push("asked")
    return dispatch(times("asked"))
  }
  const deliverable = (): boolean => {
    const { isDue } = signal
    if (!isDue) signal.whenNone(times("asked"))
    return isDue
  }
  const calls = { ...quiet, deliverable, isStopped: () => signal.isStopped } as Calls<Proc>
  const sleep = (): void => {
    did.push("asleep")
    signal.whenAsleep()
  }
  const placement =
    kind === "placement" ? jspiPlacement(calls, async () => sleep()) : parkPlacement(calls, sleep)
  const waits = twice().call as () => number
  const call = (): number => {
    did.push("call")
    signal.whenCalled(times("call"))
    return waits()
  }
  const seldom = { ...NEVER_ENDS, left: { isLeft: false } }
  return { did, signal, make: run(placement.plain(seat, call as never, "", seldom)) }
}
/** Far more than any call asks whether its turn is over. */
const MOST_TICKS = 100
/** How a program makes a call that may wait, in each placement. */
const begins = {
  placement: run,
  parked: (call: WebAssembly.ImportValue) => call as unknown as (...args: unknown[]) => unknown,
}
describe.each(["placement", "parked"] as const)("a quiet call that waits, %s", (kind) => {
  const isQuiet = (): boolean => true
  test("runs no handler, also when one is due", async () => {
    const { did, seat, placements } = untaken(leaves)
    const spec = twice({ isQuiet })
    expect(await begins[kind](placements[kind].blocking(seat, spec))(0, 0)).toBe(5)
    expect(did).toEqual({ asked: 0, waits: 2, ticks: 0 })
  })
  test("looks for what it waits for as soon as its program goes on after a stop", async () => {
    const { did, seat, placements } = untaken(leaves, 0, Infinity, 1)
    const spec = twice({ isQuiet })
    expect(await begins[kind](placements[kind].blocking(seat, spec))(0, 0)).toBe(5)
    expect(did).toEqual({ asked: 0, waits: 2, ticks: 0 })
  })
  test("ends with its program", async () => {
    const { did, seat, placements } = untaken(leaves, 0, 1)
    const call = begins[kind](placements[kind].blocking(seat, twice({ isQuiet })))
    await expect((async () => call(0, 0))()).rejects.toBe(LEAVE)
    expect(did).toEqual({ asked: 0, waits: 1, ticks: 0 })
  })
})
describe.each(["placement", "parked"] as const)("a call that keeps its turn, %s", (kind) => {
  const answers = { call: () => 5 }
  test.each([
    ["at once", 0, answers],
    ["at once, after a quick try", 0, { ...answers, quick: () => SLOW }],
    ["after a wait", 1, {}],
  ])("goes on with its answer %s, and the next call rests", async (_when, slept, more) => {
    let [looks, waits] = [0, 0]
    // Its turn is over, or it is stopped.
    const calls = { ...quiet, spent: () => ++looks > 0 } as Calls<Proc>
    const seat = newSeat<Proc>({ name: "a" })
    const placement = {
      placement: jspiPlacement<Proc>(calls, async () => void waits++),
      parked: parkPlacement<Proc>(calls, () => void waits++),
    }[kind]
    const make = (spec: BlockingImport): unknown =>
      begins[kind](placement.blocking(seat, spec))(0, 5)
    expect(await make(once(0, { ...more, keepsTurn: true }))).toBe(5)
    expect([looks, waits]).toEqual([0, slept])
    expect(await make(once(0, answers))).toBe(5)
    expect(looks).toBeGreaterThan(0)
  })
})
describe.each(["placement", "parked"] as const)("a signal that nobody takes, %s", (kind) => {
  test.each([Restart.SYS, Restart.NOHAND])(
    "ends a wait without a dispatcher, %p",
    async (restart) => {
      const { did, seat, placements } = untaken()
      const spec = once(0, { restart, interrupted: () => CUT })
      expect(await begins[kind](placements[kind].blocking(seat, spec))(0, 0)).toBe(CUT)
      expect(did.waits).toBe(0)
    },
  )
  test("ends the wait in which it comes", async () => {
    const { did, seat, placements } = untaken(undefined, 1)
    // It was woken for nothing else, so it would wait again.
    const spec = twice({ restart: Restart.SYS, interrupted: () => CUT })
    expect(await begins[kind](placements[kind].blocking(seat, spec))(0, 0)).toBe(CUT)
    expect(did.waits).toBe(1)
  })
  test("lets a call wait that goes on for every signal", async () => {
    const { did, seat, placements } = untaken()
    const placement = placements[kind]
    expect(await begins[kind](placement.blocking(seat, twice()))(0, 0)).toBe(5)
    expect(did.waits).toBe(1)
    const seldom = placement.plain(seat, once(0).call as never, "ii", NEVER_ENDS)
    expect(await run(seldom)(1, 2)).toBe(12)
    expect(did.waits).toBe(2)
  })
  test("lets every call wait when the dispatcher leaves it", async () => {
    const { did, seat, placements } = untaken(leaves)
    const spec = twice({ restart: Restart.SYS })
    expect(await begins[kind](placements[kind].blocking(seat, spec))(0, 0)).toBe(5)
    expect(did.waits).toBe(1)
  })
  test("lets a call wait that seldom does and says when another one begins, when the dispatcher leaves it", async () => {
    const { did, seat, placements } = untaken(leaves)
    const left = { isLeft: false }
    const { call } = twice()
    const seldom = placements[kind].plain(seat, call as never, "ii", { ...NEVER_ENDS, left })
    expect(await run(seldom)(1, 2)).toBe(5)
    expect(did.waits).toBe(1)
    expect(left.isLeft).toBe(false)
  })
  test("is not taken for one that was left when it comes right after a handler", async () => {
    const { did, signal, make } = noted(kind, () => {
      signal.isDue = false
      return RAN
    })
    signal.isDue = true
    // The next one comes once the program has looked for more, and before anybody notes what it has left.
    signal.whenNone = (asked) => void (signal.isDue = asked === 1)
    expect(await make()).toBe(5)
    expect(did).toEqual(["call", "asked", "call", "asked", "call"])
  })
  test("is not taken for one that was left when another thread has had that one", async () => {
    const { did, signal, make } = noted(kind, (asked) => {
      signal.isDue = false
      return asked === 1 ? 0 : RAN
    })
    signal.isDue = true
    // While the call looks once more.
    signal.whenCalled = (calls) => void (signal.isDue ||= calls === 2)
    expect(await make()).toBe(5)
    expect(did).toEqual(["call", "asked", "call", "asked", "call"])
  })
  test("is handled before the call looks again when the program was stopped", async () => {
    const { did, signal, make } = noted(kind, () => {
      // It leaves the signal for as long as it is stopped.
      if (signal.isStopped) return 0
      signal.isDue = false
      return RAN
    })
    signal.isDue = signal.isStopped = true
    signal.whenAsleep = () => void (signal.isStopped = false)
    expect(await make()).toBe(5)
    const leavesIt = ["call", "asked", "asked", "asked"]
    expect(did).toEqual(leavesIt.concat("call", "asleep", "asked", "call"))
  })
  test("is asked for before a time limit ends the call, and is not in its way once the dispatcher leaves it", async () => {
    const { did, seat, placements } = untaken(leaves)
    // What `ppoll` and `epoll_pwait` do with a mask when the time is up.
    const call = (): number => (seat.isLeft ? 0 : BLOCK)
    const limited = placements[kind].blocking(seat, once(0, { restart: Restart.NOHAND, call }))
    for (let round = 0; round < 2; round++) {
      did.asked = 0
      expect(await begins[kind](limited)(0, 0)).toBe(0)
      expect(did.asked).toBeGreaterThan(0)
    }
    expect(did.waits).toBe(0)
  })
  test("is due again for a call that a handler makes meanwhile", async () => {
    const marks: boolean[] = []
    const { seat, placements } = untaken(() => {
      marks.push(seat.isLeft)
      return 0
    })
    const spec = twice({ restart: Restart.SYS })
    expect(await begins[kind](placements[kind].blocking(seat, spec))(0, 0)).toBe(5)
    expect(marks).toContain(false)
    expect(marks).not.toContain(true)
  })
  test("gives way each time that a dispatcher leaves it", async () => {
    const { did, seat, placements } = untaken(leaves)
    const seldom = placements[kind].plain(seat, once(0).call as never, "ii", NEVER_ENDS)
    expect(await run(seldom)(1, 2)).toBe(12)
    expect(did.asked).toBeGreaterThan(0)
    expect(did.ticks).toBe(did.asked)
  })
  test("doesn't keep the turn at a loop check inside a lock of the C library", async () => {
    const did = { waits: 0, handled: 0 }
    let [isLocked, isTurnOver, ticks] = [true, true, 0]
    /** Only a wait brings the next turn, and the lock is free only once the program goes on. */
    const tick = (): number => {
      if (++ticks > MOST_TICKS) throw new Error("it asks again and again, and nobody gets a turn")
      return isTurnOver ? BLOCK : 0
    }
    const wait = (): void => {
      did.waits++
      isTurnOver = false
    }
    const calls = { ...quiet, tick, deliverable: () => did.handled === 0 } as Calls<Proc>
    const seat = newSeat<Proc>({ name: "a" })
    seat.dispatch = () => {
      if (isLocked) return 0
      did.handled++
      return RAN
    }
    const placement = {
      placement: jspiPlacement<Proc>(calls, async () => wait()),
      parked: parkPlacement<Proc>(calls, wait),
    }[kind]
    const check = begins[kind](placement.blocking(seat, once(0, { call: tick })))
    expect(await check(0, 0)).toBe(0)
    expect(did).toEqual({ waits: 1, handled: 0 })
    isLocked = false
    expect(await check(0, 0)).toBe(0)
    expect(did).toEqual({ waits: 1, handled: 1 })
  })
})

describe.each(["placement", "parked"] as const)("a call whose program is stopped, %s", (kind) => {
  test.each([
    ["waits", "itself"],
    ["seldom waits", "itself"],
    ["waits", "another program"],
    ["seldom waits", "another program"],
  ])(
    "ends for a handler when the program goes on, and isn't made again first, when it %s and %s stops it",
    async (how, who) => {
      const did = { calls: 0, handled: 0 }
      let [isStopped, isDue, stops] = [false, false, 0]
      const calls = {
        ...quiet,
        isStopped: () => isStopped,
        stops: () => stops,
        deliverable: () => isDue && !isStopped,
      } as Calls<Proc>
      const seat = newSeat<Proc>({ name: "a" })
      seat.dispatch = () => {
        isDue = false
        did.handled++
        return RAN
      }
      const stop = (): void => {
        isStopped = true
        stops++
      }
      /** SIGCONT, for which there is a handler. Another program may have stopped this one only while it slept. */
      const goOn = (): void => {
        if (!isStopped) stop()
        isStopped = false
        isDue = true
      }
      /** As a read of the terminal does in the background. There would be something to read once it goes on. */
      const call = (): number => {
        if (did.calls === 0 && who === "itself") stop()
        return did.calls++ === 0 ? BLOCK : 5
      }
      const placement = {
        placement: jspiPlacement<Proc>(calls, async () => goOn()),
        parked: parkPlacement<Proc>(calls, goOn),
      }[kind]
      const waits = { restart: Restart.SYS, interrupted: () => CUT }
      const result =
        how === "waits"
          ? begins[kind](placement.blocking(seat, { arity: 2, call, ...waits }))(0, 0)
          : run(placement.plain(seat, call as never, "ii", waits))(0, 0)
      expect(await result).toBe(CUT)
      expect(did).toEqual({ calls: 1, handled: 1 })
    },
  )
})
