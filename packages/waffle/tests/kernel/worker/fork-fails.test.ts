/** A fork that fails halfway ends only the program that asked for it: the others in its Worker go on, and so does the Worker. */
import { selectedCore } from "../host-reply.ts"
import { WorkerJobs } from "../worker-jobs.ts"
import { afterEach, expect, spyOn, test } from "bun:test"
import { ContinuationAbi } from "../../../interrupt/continuation-abi.ts"
import { WafflifyMemoryError } from "../../../interrupt/wafflify.ts"
import { WAFFLIFY_MAXIMUM_BYTES } from "../../../memory/wafflify-limits.ts"
import { EIO, ENOMEM } from "../../../kernel/abi/wire.ts"
import { sh } from "./driver.ts"
import { madeCopies, NO_MEMORY } from "./made-copies.ts"
import { forkErrno, mayForkLater, NoForkFile } from "../../../kernel/worker/fork-errno.ts"
import { type HostOptions, Spread } from "../../../kernel/worker/options.ts"
import { engine, type Image, type Program, type Snapshot } from "../../../kernel/worker/program.ts"
import { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { bootReleased } from "../check.ts"
import { Doing, G, Job } from "../../../kernel/tables/layout.ts"
import { testReleased } from "../program-tests.ts"
import { ALL_STEPS_HANG_MS, besideHost } from "../scene.ts"
import { auditKernel } from "../audit/kernel.ts"

// These forks exhaust every retry while checked Rust pauses on each store. Keep the refusal in place until the guest exits.
const noRoomTest = (name: string, work: () => Promise<void>): void =>
  testReleased(name, work, ALL_STEPS_HANG_MS)
const KILLED = 137
/** The status of a program that a fault of its own has ended. */
const FAULT = 1
const CHILDREN = 6
/** The shell comes to its Worker as a job too, before any child of it. */
const SHELL = 1
/** Something computes, so each child waits in the queue, and the only Worker takes it from there. Nothing else forks, so all are heard of. */
const queued = (children: number): string =>
  `while :; do :; done & i=0; while [ $i -lt ${children} ]; do (exit 3); echo $?; i=$((i+1)); done; kill $!; wait`
const QUEUED = queued(CHILDREN)
/** One of the children has ended with `status`, and all others as they wanted. */
const oneEnded = (status: number): string[] =>
  [String(status)].concat(Array.from({ length: CHILDREN - 1 }, () => "3"))
/** The child has the instance of its parent for as long as that lives. */
const UNTIL_ALONE = "(while kill -0 $$ 2>/dev/null; do :; done)"
/** What a shell ends with that can't fork. */
const CANNOT_FORK = 2
const BASH_CANNOT_FORK = 254
const linesOf = (out: string): string[] => out.trim().split("\n").toSorted()

const { doing } = engine
afterEach(() => void (engine.doing = doing))
/** The engine has no room for the copies of a program's functions, or for another `step`, `most` times, as soon as `when` says so. */
function refuseCopies(
  when: () => boolean,
  most = 1,
  step = Doing.NewCompanion,
): { readonly refused: () => number } {
  const real = engine.doing
  let refused = 0
  engine.doing = (what) => {
    if (what !== step || refused >= most || !when()) return real(what)
    refused++
    throw new RangeError("Out of memory")
  }
  return { refused: () => refused }
}
async function bootOne(
  options: Partial<HostOptions> & { Host?: typeof SuspendHost; worker?: number } = {},
) {
  const host = await bootReleased({ diagnostic: () => {}, ...options })
  // Without it nobody waits in the queue.
  if (options.spread === Spread.CROWDED) new WorkerJobs(host.kernel).setRoom(1)
  return host
}
/** Even a shell that reports the right child status must finish its own work. */
async function output(
  host: SuspendHost,
  script: string,
  more?: Parameters<typeof sh>[2],
): Promise<string> {
  const { out, status } = await sh(host, script, more)
  expect(status).toBe(0)
  return out
}

/** Nothing of the fork is left, and whoever comes next in this Worker finds it as before. */
async function goesOn(host: SuspendHost): Promise<void> {
  expect(await output(host, "(echo next) | cat; echo $?")).toBe("next\n0\n")
  expect(auditKernel(host.kernel)).toEqual([])
  // All memory that the tables count now is that of kept instances.
  expect(host.kernel.memoryHeld()).toBe(host.slots.held)
}

test("each engine says in its own way that it has no memory for a fork", () => {
  const isTooLarge = Object.assign(new Error("allocation size overflow"), { name: "InternalError" })
  // Firefox also throws nothing but this text.
  for (const error of [new RangeError("Out of memory"), isTooLarge, "out of memory"])
    expect(forkErrno(error)).toBe(ENOMEM)
  expect(forkErrno(new Error("something else"))).toBe(EIO)
})
test("a fork is worth another try when memory was missing, but not when there can never be enough", () => {
  const size = 1 << 20
  // Its memory could not grow, and a program for which it would need more than it may ever have.
  const full = new WafflifyMemoryError("used all", size, size)
  const tooLarge = new WafflifyMemoryError("needs more", size, WAFFLIFY_MAXIMUM_BYTES + 1)
  expect([full, tooLarge].map(forkErrno)).toEqual([ENOMEM, ENOMEM])
  const isTooLarge = Object.assign(new Error("allocation size overflow"), { name: "InternalError" })
  const noMemory = [
    new RangeError("Out of memory"),
    "out of memory",
    isTooLarge,
    new NoForkFile(ENOMEM),
    full,
  ]
  expect(noMemory.map(mayForkLater)).toEqual(noMemory.map(() => true))
  const ownStack = [
    new RangeError("Maximum call stack size exceeded"),
    new RangeError("Maximum call stack size exceeded."),
    Object.assign(new Error("too much recursion"), { name: "InternalError" }),
  ]
  expect(ownStack.map(forkErrno)).toEqual(ownStack.map(() => ENOMEM))
  const wrong = [new NoForkFile(EIO), new WebAssembly.CompileError("refused"), tooLarge]
  const others = wrong.concat(ownStack)
  expect(others.map(mayForkLater)).toEqual(others.map(() => false))
})
testReleased("without room for its own copies a program hears that it can't fork", async () => {
  const host = await bootOne()
  const { refused } = refuseCopies(() => true)
  const { out, err, status } = await sh(host, "trap 'echo ends' EXIT; (echo child); :")
  expect(status).toBe(CANNOT_FORK)
  expect({ out, refused: refused() }).toEqual({ out: "ends\n", refused: 1 })
  expect(err).toContain("Cannot fork")
  await goesOn(host)
})
testReleased("a parent that finds no room for an instance of its own waits for one", async () => {
  // If a turn ended before `sleep` begins, the child would ask for an instance first, and be refused in place of the parent.
  const host = await bootOne({ sliceMs: Infinity })
  let copies = 0
  // The first ones are for its first instance, which its child keeps.
  const { refused } = refuseCopies(() => ++copies > 1)
  const { out, status } = await sh(host, "(sleep 0.05; echo child); echo parent $?")
  expect({ out, status, refused: refused() }).toEqual({
    out: "child\nparent 0\n",
    status: 0,
    refused: 1,
  })
  await goesOn(host)
})
noRoomTest("a parent for which there is never room ends after a while", async () => {
  const host = await bootOne()
  let copies = 0
  const { refused } = refuseCopies(() => ++copies > 1, Infinity)
  const { status } = await sh(host, `${UNTIL_ALONE}; echo parent $?`)
  expect(status).toBe(KILLED)
  expect(refused()).toBeGreaterThan(1)
  // From then on whoever wants to fork is told before.
  const next = await sh(host, `${UNTIL_ALONE}; echo parent $?`)
  expect([next.out, next.status]).toEqual(["", CANNOT_FORK])
  expect(next.err).toContain("Cannot fork")
  engine.doing = doing
  await goesOn(host)
})
noRoomTest("an instance that was only kept doesn't mean that there is memory again", async () => {
  // On a busy computer the script below can need three shells. Those of the last two that end are kept, with their copies.
  const host = await bootOne({ kept: { slots: 2, pages: 480, grown: 32 } })
  await output(host, "(sleep 0.05; :); :")
  // The shell begins in one of them and gets the other after its first fork. After the second one there is none.
  const { refused } = refuseCopies(() => true, Infinity)
  const twice = `${UNTIL_ALONE} & ${UNTIL_ALONE} & echo parent`
  expect((await sh(host, twice)).status).toBe(KILLED)
  expect(refused()).toBeGreaterThan(1)
  const next = await sh(host, twice)
  expect([next.out, next.status]).toEqual(["", CANNOT_FORK])
  engine.doing = doing
  await goesOn(host)
})
/** The engine has room for one more from now on, which a fork needs for the child. Nothing is kept that could be used instead. */
function takeAllButOne({ slots }: SuspendHost): void {
  slots.makeRoom()
  let copies = 0
  refuseCopies(() => ++copies > 1, Infinity)
}
const STAYS = `${UNTIL_ALONE} & echo parent; kill $!`
/** What a shell answers that was told in time that there is no memory for its child. */
const isTold = { out: "", status: CANNOT_FORK, err: expect.stringContaining("Cannot fork") }
/** Counts who is to go on in another Worker, where nobody has time. */
class Counting extends SuspendHost {
  sentAway = 0
  protected override sendCaptured(): boolean {
    this.sentAway++
    return false
  }
}
/** Another Worker has found the engine out of memory. */
async function exhausted(host: SuspendHost, worker: number): Promise<void> {
  const { kernel } = await besideHost(host, worker)
  const before = kernel.words[G.Exhausted]!
  expect(selectedCore(kernel).starve(true)).toBe((before + 1) | 0)
  expect(kernel.words[G.Exhausted]).toBe((before + 1) | 0)
}
/** From the call of the answer on, the first Worker has nothing to do, and can go on with a saved shell. */
async function idleHome(host: SuspendHost): Promise<() => void> {
  const { id } = await host.programFor("dash")
  const { jobs } = await besideHost(host, 0)
  for (const kind of [Job.Resume, Job.ResumeWhole]) jobs.addModule(id, kind)
  return () => jobs.begin()
}
/** It computes for more than one slice. */
const COMPUTES = "(i=0; while [ $i -lt 30000 ]; do i=$((i+1)); done); echo parent"
noRoomTest("an engine that has given a memory again may have none the next time", async () => {
  const host = await bootOne()
  takeAllButOne(host)
  // Nobody knew before.
  expect((await sh(host, STAYS)).status).toBe(KILLED)
  engine.doing = doing
  host.slots.makeRoom()
  const { made } = host.slots.counts
  expect(await output(host, STAYS)).toBe("parent\n")
  expect(host.slots.counts.made).toBeGreaterThan(made)
  takeAllButOne(host)
  expect(await sh(host, STAYS)).toMatchObject(isTold)
  engine.doing = doing
  await goesOn(host)
})
testReleased("a fork is told in time when another Worker had no memory before", async () => {
  const host = await bootOne()
  await exhausted(host, 1)
  takeAllButOne(host)
  expect(await sh(host, STAYS)).toMatchObject(isTold)
  engine.doing = doing
  await goesOn(host)
})
noRoomTest("a fork is told in time when there was no memory for the tool before", async () => {
  let tries = 0
  const host = await bootOne({
    companion: async (program) => {
      if (++tries === 1) throw NO_MEMORY
      return madeCopies(program)
    },
  })
  takeAllButOne(host)
  // The copies of `dash` are there as soon as it starts. Those of `bash` are in files of their own, and come with its first fork.
  expect(await sh(host, STAYS, { argv: ["/usr/bin/bash", "-c", STAYS] })).toMatchObject({
    out: "",
    status: BASH_CANNOT_FORK,
    err: expect.stringContaining("fork: "),
  })
  expect(tries).toBe(2)
  engine.doing = doing
  await goesOn(host)
})
testReleased.each([
  ["whose child computes", COMPUTES, 0],
  ["whose child has ended in another Worker than the first", "(:); echo parent", 1],
] as const)(
  "a parent %s stays where it has an instance when there may be no other",
  async (_, script, worker) => {
    const isSent = async (wasExhausted: boolean): Promise<boolean> => {
      const host = (await bootOne({ Host: Counting, worker, sliceMs: 1 })) as Counting
      const begins = worker === 0 ? undefined : await idleHome(host)
      if (wasExhausted) await exhausted(host, 2)
      // An idle Worker would get the shell itself, so it is idle only once that runs, which is when it says something.
      let said = ""
      const stdout = (bytes: Uint8Array): void => {
        if (said === "") begins?.()
        said += new TextDecoder().decode(bytes)
      }
      await output(host, `echo begins; ${script}`, { stdout, atOnce: true })
      expect(said).toBe("begins\nparent\n")
      return host.sentAway > 0
    }
    expect([await isSent(false), await isSent(true)]).toEqual([true, false])
  },
)
const FORKS = "(:); (:); (:)"
/** 4 MiB of text, so the shell is larger from then on. */
const GROWS = `y=0123456789abcdef; ${"y=$y$y$y$y; ".repeat(9)}`
/**
 * Another Worker had no memory. No instance is kept, so each place for a parent is a new one. With the core in Rust an idle Worker
 * has empty memories for them.
 */
async function bootRefused(options: Partial<HostOptions> = {}): Promise<SuspendHost> {
  const host = await bootOne({
    kept: { slots: 0, pages: 0, grown: 0 },
    sliceMs: Infinity,
    ...options,
  })
  await exhausted(host, 1)
  // It hears of that at its first fork.
  await output(host, "(:)")
  return host
}
/** How many instances `script` has needed besides that of the shell. */
async function placesFor(host: SuspendHost, script: string): Promise<number> {
  const { slots } = host
  // As a Worker does itself that has nothing else to do. With the core in Rust it can make empty memories then.
  slots.tidy()
  const { made } = slots.counts
  expect(await output(host, `${script}; echo parent`)).toBe("parent\n")
  return slots.counts.made - made - 1
}
testReleased(
  "after a while without a refusal, a memory from the engine is enough again for forks up to its size",
  async () => {
    expect(await placesFor(await bootRefused({ calmMs: Infinity }), FORKS)).toBe(3)
    const host = await bootRefused({ calmMs: 0 })
    // The shell itself got one after that while.
    expect(await placesFor(host, FORKS)).toBe(0)
    expect(await placesFor(host, `${GROWS}${FORKS}`)).toBe(1)
    expect(await placesFor(host, `${GROWS}${FORKS}`)).toBe(0)
  },
)
testReleased(
  "an engine that still has no memory after that while is asked again only a while later",
  async () => {
    const host = await bootRefused()
    const now = performance.now.bind(performance)
    const clock = spyOn(performance, "now")
    const wait = (minutes: number): void =>
      void clock.mockImplementation(() => now() + minutes * 60_000)
    try {
      wait(1)
      // The start of the shell asks. It gets an instance all the same, and nothing counts twice.
      const { refused } = refuseCopies(() => true, 1, Doing.NewInstance)
      expect(await placesFor(host, FORKS)).toBe(3)
      expect(refused()).toBe(1)
      wait(2)
      expect(await placesFor(host, FORKS)).toBe(0)
      await goesOn(host)
    } finally {
      clock.mockRestore()
    }
  },
)
testReleased("a child from the queue that finds no room waits for some", async () => {
  const host = await bootOne({ spread: Spread.CROWDED })
  const { refused } = refuseCopies(() => host.counters.taken > SHELL)
  const out = await output(host, QUEUED)
  expect({ lines: linesOf(out), refused: refused() }).toEqual({
    lines: Array.from({ length: CHILDREN }, () => "3"),
    refused: 1,
  })
  await goesOn(host)
})
class GivingUp extends SuspendHost {
  hasGivenUp = false
  protected override bury(...given: Parameters<SuspendHost["bury"]>): void {
    this.hasGivenUp = true
    super.bury(...given)
  }
}
noRoomTest("one for which there is never room ends, and its parent hears of it", async () => {
  const host = (await bootOne({ spread: Spread.CROWDED, Host: GivingUp })) as GivingUp
  // Nobody else is taken from the queue while the first one waits.
  const { refused } = refuseCopies(
    () => host.counters.taken === SHELL + 1 && !host.hasGivenUp,
    Infinity,
  )
  const out = await output(host, QUEUED)
  expect(linesOf(out)).toEqual(oneEnded(KILLED))
  expect(refused()).toBeGreaterThan(1)
  await goesOn(host)
})
/** Whoever needs an instance has to ask the engine for it. */
const NONE_KEPT = { slots: 0, pages: 0, grown: 0, ahead: 0 }
testReleased(
  "a child stays where its parent has an instance when there may be no other",
  async () => {
    const host = await bootOne({ spread: Spread.CROWDED, kept: NONE_KEPT })
    await exhausted(host, 1)
    refuseCopies(() => host.counters.taken > SHELL, Infinity)
    const out = await output(host, queued(1))
    expect({ out, taken: host.counters.taken }).toEqual({ out: "3\n", taken: SHELL })
    engine.doing = doing
    await goesOn(host)
  },
)
/** Something computes, so `cat` would start in another Worker, which could do so at once because it is compiled. */
const LEAVES = `echo a >x; cat x; (while :; do :; done) & job=$!; cat x & wait $!; echo $?; kill $job; wait $job || :`
testReleased("a program starts where it has an instance when there may be no other", async () => {
  const host = await bootOne({ spread: Spread.CROWDED, kept: NONE_KEPT })
  await exhausted(host, 1)
  refuseCopies(() => host.counters.taken > SHELL, Infinity, Doing.NewInstance)
  const out = await output(host, LEAVES)
  expect({ out, taken: host.counters.taken }).toEqual({ out: "a\na\n0\n", taken: SHELL })
  engine.doing = doing
  await goesOn(host)
})

/** What the first child has saved is broken when it leaves for the queue. Its parent still has the right one. */
class Breaking extends SuspendHost {
  broken = 0
  protected override sendCaptured(program: Program, snapshot: Snapshot, queue: boolean): boolean {
    const { arena, bytes, ranges } = snapshot
    const at = arena - ranges[0]!.from
    if (queue && this.broken++ === 0) bytes.fill(0xff, at, at + ContinuationAbi.header.bytes)
    return super.sendCaptured(program, snapshot, queue)
  }
}
testReleased("a child from the queue whose saved stack is broken ends by that", async () => {
  const host = await bootOne({ spread: Spread.CROWDED, Host: Breaking })
  const out = await output(host, QUEUED)
  expect(linesOf(out)).toEqual(oneEnded(FAULT))
  await goesOn(host)
})

/**
 * The first fork of a program with one thread goes as that of one with several does, and nobody foresaw how its copy fails.
 */
class FailingCopy extends SuspendHost {
  failures = 0
  protected override lacksCopies(image: Image): boolean {
    const { kernel } = this
    const { hasThreads } = kernel
    // Whoever asks next decides how the program forks.
    if (this.failures === 0)
      kernel.hasThreads = () => {
        kernel.hasThreads = hasThreads
        return true
      }
    return super.lacksCopies(image)
  }
  protected override copyApart(
    ...given: Parameters<SuspendHost["copyApart"]>
  ): ReturnType<SuspendHost["copyApart"]> {
    if (this.failures++ === 0) throw new Error("says the test")
    return super.copyApart(...given)
  }
}
testReleased("a copy beside other threads that fails ends its program", async () => {
  const host = await bootOne({ Host: FailingCopy })
  const { out, status } = await sh(host, "(echo child); echo parent")
  expect({ out, status }).toEqual({ out: "", status: FAULT })
  await goesOn(host)
})
