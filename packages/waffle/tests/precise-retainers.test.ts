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
  const closure = make(target)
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

// Such a word can keep an object through every collection, and that is no leak.
test("nobody holds what only a word on the thread's stack points to", async () => {
  const seen: unknown[] = []
  const look = async (probe: RetentionProbe): Promise<void> => {
    // From here on nothing but the frame that waits below has the target.
    await Bun.sleep(1)
    seen.push(await holderAmong([probe], SHORT_MS), probe.collected())
  }
  const holdOnStack = (): number => {
    const [probe, target] = probed()
    // Bun lets everything else run within this call until the promise is settled.
    void expect(look(probe)).resolves.toBeUndefined()
    return target.value
  }
  expect(holdOnStack()).toBe(1)
  expect(seen).toEqual([undefined, false])
})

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
