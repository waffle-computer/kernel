import { noFTL, noInline, numberOfDFGCompiles } from "bun:jsc"
import { expect, test } from "bun:test"
import { Jspi } from "../kernel/abi/placement.ts"
import { build, call, EXTERNREF } from "./kernel/worker/module.ts"
import { arraysOf, holderAmong, RetentionProbe } from "./precise-retainers.ts"

const LOCAL_GET = 0x20
/** The objects here stay on purpose, so it is of no use to collect for long. */
const SHORT_MS = 100

class Target {
  readonly value = 1
}

/** A target only a pending timer holds, and the probe that finds it. */
function timerHeld(): { readonly probe: RetentionProbe; readonly clear: () => void } {
  const target = new Target()
  const timer = setTimeout(() => console.log(target.value), 100_000)
  return { probe: new RetentionProbe(target), clear: () => clearTimeout(timer) }
}

// Exercises the snapshot format contract, so a Bun upgrade that changes it fails here.
test("the probe names a timer that holds its target", async () => {
  const { probe, clear } = timerHeld()
  try {
    expect(await probe.holder()).toContain("Timeout -callback->")
  } finally {
    clear()
  }
})

/** A `WeakRef` to another object that also holds `target` in an ordinary property. */
function weakRefHolding(target: Target): WeakRef<Target> & { readonly held: Target } {
  return Object.assign(new WeakRef(new Target()), { held: target })
}

function probed(): [RetentionProbe, Target] {
  const target = new Target()
  return [new RetentionProbe(target), target]
}

test("the probe follows a WeakRef's ordinary properties", async () => {
  const [probe, target] = probed()
  const holder = weakRefHolding(target)
  expect(await probe.holder()).toContain("WeakRef -held-> target")
  expect(holder.held.value).toBe(1)
})

/** A program that has its argument only on its stack while it waits. */
const WAITS = new WebAssembly.Module(
  build({
    imports: [{ module: "test", name: "wait", params: [], results: [] }],
    functions: [
      {
        params: [EXTERNREF],
        results: [EXTERNREF],
        code: call(0).concat(LOCAL_GET, 0),
        export: "run",
      },
    ],
  }),
)
/** Starts a program that has only `held` on its stack, until `finish` is called. */
function waitingWith(held: object): { readonly finish: () => Promise<void> } {
  const { promise, resolve } = Promise.withResolvers<void>()
  const wait = new Jspi.Suspending(() => promise)
  const { exports } = new WebAssembly.Instance(WAITS, { test: { wait } })
  const run = Jspi.promising(exports.run) as unknown as (held: object) => Promise<unknown>
  const ended = run(held).then(() => {})
  return {
    finish: () => {
      resolve()
      return ended
    },
  }
}

test("a program that waits may hold what is on its stack", async () => {
  const start = (): [RetentionProbe, () => Promise<void>] => {
    const [probe, target] = probed()
    return [probe, waitingWith(target).finish]
  }
  const [probe, finish] = start()
  expect(await holderAmong([probe], SHORT_MS)).toContain("a suspended program")
  await finish()
  expect(await holderAmong([probe])).toBeUndefined()
})

/** Far more calls than an optimizing compile needs. */
const MOST_CALLS = 1_000_000
let closures = 0
/**
 * The only closure of its function, and optimized. Such code has what the closure captured as constants. While something keeps
 * the closure, a word on a stack too, the engine marks the code, in most collections as a root of its own that leads to the target.
 */
function optimizedClosure(target: Target): () => number {
  // A text of its own each time. The engine shares the code of equal texts, and after a second closure it has no such constants.
  const text = `return () => target.value // ${closures++}`
  const make = new Function("target", text) as (of: Target) => () => number
  return optimized(make(target))
}
function optimized(closure: () => number): () => number {
  noInline(closure)
  noFTL(closure)
  expect(numberOfDFGCompiles(closure)).toBe(0)
  for (let i = 0; i < MOST_CALLS && numberOfDFGCompiles(closure) === 0; i++) closure()
  expect(numberOfDFGCompiles(closure)).toBeGreaterThan(0)
  return closure
}

test("optimized code of a dropped closure holds nothing", async () => {
  const start = (): RetentionProbe => {
    const [probe, target] = probed()
    optimizedClosure(target)
    return probe
  }
  const probes = Array.from({ length: 10 }, start)
  expect(await holderAmong(probes)).toBeUndefined()
  // A word on the stack may keep a few that are gone.
  expect(probes.filter((probe) => probe.collected()).length).toBeGreaterThan(5)
})

test("optimized code doesn't stand for the stack that has its closure", async () => {
  const start = (): [RetentionProbe, () => Promise<void>] => {
    const [probe, target] = probed()
    return [probe, waitingWith(optimizedClosure(target)).finish]
  }
  const [probe, finish] = start()
  expect(await holderAmong([probe], SHORT_MS)).toContain("a suspended program")
  await finish()
  expect(await holderAmong([probe])).toBeUndefined()
})

test("an optimized closure that a timer has is still reported", async () => {
  const start = (): [RetentionProbe, ReturnType<typeof setTimeout>] => {
    const [probe, target] = probed()
    return [probe, setTimeout(optimizedClosure(target), 100_000)]
  }
  const [probe, timer] = start()
  try {
    expect(await holderAmong([probe], SHORT_MS)).toContain("Timeout -callback->")
  } finally {
    clearTimeout(timer)
  }
})

test("a function that is held doesn't hold what its optimized closure has", async () => {
  const text = `return () => target.value // held maker ${closures++}`
  const makers = [new Function("target", text) as (of: Target) => () => number]
  const start = (): [RetentionProbe, () => Promise<void>] => {
    const [probe, target] = probed()
    return [probe, waitingWith(optimized(makers[0]!(target))).finish]
  }
  const [probe, finish] = start()
  expect(await holderAmong([probe], SHORT_MS)).toContain("a suspended program")
  await finish()
  expect(await holderAmong([probe])).toBeUndefined()
  expect(makers.length).toBe(1)
})

// Compiled code also hangs behind its function, by an edge like any other. So it must be gone before a snapshot decides.
test("a collection drops compiled code when something stays", async () => {
  const [probe, target] = probed()
  const closure = optimizedClosure(target)
  expect(await holderAmong([probe], SHORT_MS)).toBeDefined()
  expect(numberOfDFGCompiles(closure)).toBe(0)
  expect(closure()).toBe(1)
})

/** What the probe says of a target that only a frame of this thread has, through what `hold` returns, and whether it is gone. */
function seenOnStack(hold: (target: Target) => object): unknown[] {
  const seen: unknown[] = []
  const look = async (probe: RetentionProbe): Promise<void> => {
    // From here on nothing but the frame that waits below has the target.
    await Bun.sleep(1)
    seen.push(await holderAmong([probe], SHORT_MS), probe.collected())
  }
  const start = (): [RetentionProbe, object] => {
    const [probe, target] = probed()
    return [probe, hold(target)]
  }
  const holdOnStack = (): object => {
    const [probe, word] = start()
    // Bun lets everything else run within this call until the promise is settled.
    void expect(look(probe)).resolves.toBeUndefined()
    return word
  }
  expect(holdOnStack()).toBeObject()
  return seen
}

// Such a word can keep an object through every collection, and that is no leak.
test("nobody holds what only a word on the thread's stack points to", () => {
  expect(seenOnStack((target) => target)).toEqual([undefined, false])
})

class Key {
  other: unknown
}
const known = new WeakMap<Key, object>()

test("the value of a WeakMap is not held when only a word on the stack points to its key", () => {
  const keyOf = (target: Target): Key => {
    const key = new Key()
    known.set(key, { target })
    return key
  }
  expect(seenOnStack(keyOf)).toEqual([undefined, false])
})

test("nor is what its key has when the value leads back to the key", () => {
  const keyOf = (target: Target): Key => {
    const key = new Key()
    key.other = { target }
    known.set(key, { key })
    return key
  }
  expect(seenOnStack(keyOf)).toEqual([undefined, false])
})

test("nor is what listens to an object that only the stack points to", () => {
  const eventsOf = (target: Target): EventTarget => {
    const events = new EventTarget()
    events.addEventListener("retained", () => console.log("heard", target.value))
    return events
  }
  expect(seenOnStack(eventsOf)).toEqual([undefined, false])
})

/** Has `target` only in the value of a key. */
function keyFor(target: Target): Key {
  const key = new Key()
  known.set(key, { target })
  return key
}

test("the value of a WeakMap is held when its key is, also through a second map", async () => {
  const keys: Key[] = []
  const start = (): RetentionProbe[] => {
    const [first, one] = probed()
    const [second, two] = probed()
    keys.push(keyFor(one))
    // The key of the second entry is the value of the first.
    const between = keyFor(two)
    const outer = new Key()
    known.set(outer, between)
    keys.push(outer)
    return [first, second]
  }
  const [first, second] = start()
  expect(await holderAmong([first!], SHORT_MS)).toEndWith(
    "Key -value in a WeakMap-> Object -target-> target",
  )
  expect(await holderAmong([second!], SHORT_MS)).toEndWith(
    "Key -value in a WeakMap-> Key -value in a WeakMap-> Object -target-> target",
  )
  keys.length = 0
  expect(await holderAmong([first!, second!])).toBeUndefined()
})

interface HeldValue {
  readonly start: (key: Key) => object
  readonly end: (value: object) => void
}
/** What Bun holds by itself, although it is also the value of a key that nothing else leads to. */
const HELD_VALUES: Readonly<Record<string, HeldValue>> = {
  "a timer": {
    start: (key) => setTimeout(() => console.log("time", key.other), 100_000),
    end: (timer) => clearTimeout(timer as Timer),
  },
  "an open channel": {
    start: (key) => {
      const channel = new BroadcastChannel("precise-retainers")
      channel.onmessage = () => console.log("message", key.other)
      return channel
    },
    end: (channel) => (channel as BroadcastChannel).close(),
  },
}
test.each(Object.entries(HELD_VALUES))(
  "%s is still reported when it is the value of a WeakMap too",
  async (_, { start, end }) => {
    const hold = (): [RetentionProbe, WeakRef<object>] => {
      const [probe, target] = probed()
      const key = new Key()
      key.other = target
      const value = start(key)
      known.set(key, value)
      return [probe, new WeakRef(value)]
    }
    const [probe, value] = hold()
    try {
      expect(await holderAmong([probe], SHORT_MS)).toEndWith("Key -other-> target")
    } finally {
      end(value.deref()!)
    }
    expect(await holderAmong([probe])).toBeUndefined()
  },
)

/** Copies of arrays that nobody has any more. */
function keepCopies(kept: Uint8Array[], length: number): void {
  for (let at = 0; at < 40; at++) kept.push(new Uint8Array(new Uint8Array(length).fill(at)))
}

test("arrays are counted by their length, copies too, and not after they are gone", async () => {
  const length = 7001
  const kept: Uint8Array[] = []
  keepCopies(kept, length)
  keepCopies(kept, length + 1)
  await Bun.sleep(0)
  // A word on the stack may keep a few that are gone.
  expect(arraysOf(length)).toBeWithin(40, 50)
  kept.length = 0
  await Bun.sleep(0)
  expect(arraysOf(length)).toBeLessThan(10)
})
