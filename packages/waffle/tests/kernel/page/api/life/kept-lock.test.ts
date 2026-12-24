/** A Worker stands still while it has the kernel's lock, and the runtime ends. */
import { expect, test } from "bun:test"
import { runtimeAvailability } from "../../../../../kernel/page/api/start.ts"
import {
  type Files,
  G,
  Head,
  Kernel,
  LOCK_WAITERS,
  TERMINAL_BASE,
  TerminalRow,
} from "../../../core.ts"
import { ProgramLoadKind } from "../../../../../proc/types.ts"
import type { RuntimeOptions } from "../../../../../runtime.ts"
import { Errno, isVfsErrnoError } from "../../../../../vfs/errno.ts"
import { makeRuntime } from "../fake-worker.ts"

/** Nobody else in these tests has this number. */
const HOLDER = 7
const PROGRAM = "/bin/sleep"
/** Doesn't notice its end. The other one would then wait for the lock on the thread of the test, and so for ever. */
const DEAF = "/bin/deaf"
/** Longer than the longest pause between two tries. */
const LAST_TRY_MS = 100
const LOOK_MS = 200
const TOO_LONG_MS = 5000
const NO_STREAMS = { stdin: "closed", stdout: "closed", stderr: "closed" } as const
const KEPT = "somebody keeps the lock"
const ENDED = "Error: Runtime was disposed while running a command"

const namesIn = (files: Files, path: string): readonly string[] => {
  const names = files.namesIn(path)
  return typeof names === "number" ? [] : names
}

/** The lock of a runtime, which somebody can keep for good. */
class KeptLock {
  constructor(
    private readonly holder: Kernel,
    private readonly words: Int32Array,
  ) {}
  keep(): void {
    this.holder.mutex.take()
  }
  /** Tries to be the one who has it between two steps of a start. */
  async keepOnce(isTime: () => boolean): Promise<void> {
    while (!isTime()) await new Promise<void>((resolve) => void setImmediate(resolve))
    this.keep()
  }
  /** Whoever asks for it leaves a mark in its word. */
  async isAskedFor(): Promise<boolean> {
    Atomics.and(this.words, Head.LOCK, ~LOCK_WAITERS)
    await Bun.sleep(LOOK_MS)
    return (Atomics.load(this.words, Head.LOCK) & LOCK_WAITERS) !== 0
  }
}
/** `atOnce` keeps it before the page has made its first call. */
async function startWithLock(options: RuntimeOptions, atOnce = false) {
  const { promise, resolve } = Promise.withResolvers<KeptLock>()
  const programs = {
    [PROGRAM]: ({ sleep }: { sleep(): Promise<never> }) => sleep(),
    [DEAF]: () => new Promise<never>(() => {}),
  }
  const made = makeRuntime(programs, options, async (memory, at) => {
    const words = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
    const lock = new KeptLock(new Kernel(memory, at, HOLDER), words)
    if (atOnce) lock.keep()
    resolve(lock)
  })
  return { ...made, lock: await promise }
}
async function runtimeWithLock(options: RuntimeOptions = {}) {
  const made = await startWithLock(options)
  await made.runtime.filesystem.ready()
  return made
}
/** An end that failed in several steps has an error of each. */
const whyOf = (error: unknown): string =>
  error instanceof AggregateError ? error.errors.map(String).join("\n") : String(error)
async function endsInVain({ runtime, lock }: Awaited<ReturnType<typeof runtimeWithLock>>) {
  expect(await lock.isAskedFor()).toBe(true)
  // Not `rejects`: that holds up the whole run when the end never comes.
  expect(whyOf(await runtime.dispose().catch((error: unknown) => error))).toContain(KEPT)
  await Bun.sleep(LAST_TRY_MS)
  expect(await lock.isAskedFor()).toBe(false)
}

test("a command that was to be killed asks no more for a lock that never comes back", async () => {
  const made = await runtimeWithLock()
  const { runtime, started, lock } = made
  const command = runtime.spawn(PROGRAM)
  while (started.length === 0) await Bun.sleep(1)
  lock.keep()
  const end = command.kill().catch(String)
  await endsInVain(made)
  expect(await end).toBe(ENDED)
})
test("nor does a command that was to get its pipes", async () => {
  const made = await runtimeWithLock()
  made.lock.keep()
  const end = made.runtime.run(PROGRAM).catch(String)
  await endsInVain(made)
  expect(await end).toBe(ENDED)
})
test("nor does one that was to start without any", async () => {
  const made = await runtimeWithLock()
  made.lock.keep()
  const end = made.runtime.run(PROGRAM, [], NO_STREAMS).catch(String)
  await endsInVain(made)
  expect(await end).toBe(ENDED)
})

/** So long a call about a file waits for the lock at the end. */
const IMPATIENT: RuntimeOptions = { filesystem: { shutdownTimeoutMs: 100 } }
const errnoOf = (error: unknown): unknown => (isVfsErrnoError(error) ? error.errno : error)

test("a hook that needs a file is told that it can't have it, and the page is free again", async () => {
  const { runtime, lock } = await runtimeWithLock(IMPATIENT)
  const seen: unknown[] = []
  for (const name of ["x", "y"])
    runtime.onDispose(async () => {
      seen.push(await runtime.filesystem.writeFile(`/tmp/${name}`, name).catch(errnoOf))
    })
  lock.keep()
  expect(await runtime.dispose().catch(String)).toContain(KEPT)
  expect(seen).toEqual([Errno.ECANCELED, Errno.ECANCELED])
  expect(runtimeAvailability().state).toBe("free")
})
test("a call about a file that was open already is answered too, and asks no more for the lock", async () => {
  const made = await runtimeWithLock(IMPATIENT)
  made.lock.keep()
  const reading = made.runtime.filesystem.readText("/tmp/x").catch(errnoOf)
  await endsInVain(made)
  expect(await reading).toBe(Errno.ECANCELED)
})
/** It has heard of a change, so it looks for more. */
async function watching({ runtime }: Awaited<ReturnType<typeof runtimeWithLock>>): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<unknown>()
  runtime.filesystem.watch("/tmp", { onBatch: resolve })
  await Bun.sleep(LAST_TRY_MS)
  await runtime.filesystem.writeFile("/tmp/before", "x")
  await promise
}
test("a hook that needs a file is told so too when somebody watches files", async () => {
  const made = await runtimeWithLock(IMPATIENT)
  const { runtime, lock } = made
  await watching(made)
  const seen: unknown[] = []
  runtime.onDispose(async () => {
    seen.push(await runtime.filesystem.writeFile("/tmp/x", "x").catch(errnoOf))
  })
  lock.keep()
  expect(await runtime.dispose().catch(String)).toContain(KEPT)
  expect(seen).toEqual([Errno.ECANCELED])
  await Bun.sleep(LAST_TRY_MS)
  expect(await lock.isAskedFor()).toBe(false)
})
test("so is a call behind a watch that is being opened", async () => {
  const made = await runtimeWithLock(IMPATIENT)
  const { filesystem } = made.runtime
  made.lock.keep()
  const watch = filesystem.watch("/tmp", {})
  await Bun.sleep(LAST_TRY_MS)
  const reading = filesystem.readText("/tmp/x").catch(errnoOf)
  await endsInVain(made)
  expect(await reading).toBe(Errno.ECANCELED)
  await watch.closed
})
test("so are a program that is being installed and a command that waits for it", async () => {
  const made = await runtimeWithLock(IMPATIENT)
  const { runtime, lock } = made
  lock.keep()
  const heard: unknown[] = []
  runtime.registerProgram("/bin/late", {
    source: () => Promise.reject(new Error("nobody runs it")),
    onLoad: (state) => heard.push(state.kind === ProgramLoadKind.ERROR && errnoOf(state.error)),
  })
  const end = runtime.run("/bin/late").catch(String)
  await endsInVain(made)
  expect(await end).toBe(ENDED)
  expect(heard).toEqual([Errno.ECANCELED])
})
test("a start that waits for the lock ends with its runtime, and asks no more for it", async () => {
  const { runtime, lock } = await startWithLock(IMPATIENT, true)
  const starting = runtime.filesystem.ready().catch(String)
  expect(await lock.isAskedFor()).toBe(true)
  await runtime.dispose()
  expect(await starting).toBe("Error: Runtime is disposed")
  await Bun.sleep(LAST_TRY_MS)
  expect(await lock.isAskedFor()).toBe(false)
})
/** What `work` came to, or that nobody knows it after a while. */
const settled = (work: Promise<unknown>): Promise<unknown> =>
  Promise.race([work.then(() => "done", String), Bun.sleep(TOO_LONG_MS).then(() => "waits")])
test("nor does a booted system that can't be stopped, and nobody waits for its end", async () => {
  const made = await runtimeWithLock()
  const { runtime, started, lock } = made
  const system = await runtime.boot(PROGRAM)
  while (started.length === 0) await Bun.sleep(1)
  lock.keep()
  const reading = settled(system.console.output.getReader().closed)
  await endsInVain(made)
  const ends = [settled(system.result), settled(system.forceStop()), reading]
  expect(await Promise.all(ends)).not.toContain("waits")
  expect(await settled(system.result)).toContain("the lock stays taken")
})
/** Some waits for the lock come one after the other here. */
const LONG_TEST_MS = 60_000

test(
  "a booted system says so when its lock is kept after its end, before its runtime ends",
  async () => {
    const { runtime, started, lock, worker } = await runtimeWithLock()
    const system = await runtime.boot(DEAF)
    while (started.length === 0) await Bun.sleep(1)
    const terminal = system.openTerminal()
    await terminal.ready
    const unready = system.openTerminal()
    const stopping = system.forceStop().catch(String)
    await lock.keepOnce(() => worker.words[G.Over] !== 0)
    expect(await terminal.closeAndDrain().catch(String)).toContain(KEPT)
    await unready.closeAndDrain().catch(() => {})
    expect(await stopping).toContain(KEPT)
    expect(await system.result.catch(String)).toContain(KEPT)
    expect(whyOf(await runtime.dispose().catch((error: unknown) => error))).toContain(KEPT)
    expect(runtimeAvailability().state).toBe("free")
  },
  LONG_TEST_MS,
)
test(
  "a terminal that waits for the lock before it is there is closed at once",
  async () => {
    const { runtime, started, lock } = await runtimeWithLock()
    const system = await runtime.boot(DEAF)
    while (started.length === 0) await Bun.sleep(1)
    lock.keep()
    const terminal = system.openTerminal()
    expect(await settled(terminal.closeAndDrain())).toBe("done")
    expect((await terminal.output.getReader().read()).done).toBe(true)
    await runtime.dispose().catch(() => {})
    expect(await settled(terminal.ready)).toContain("Terminal is closed")
  },
  LONG_TEST_MS,
)
/** How far a start has come when somebody takes the lock for good. */
const MOMENTS: Readonly<Record<string, (made: ReturnType<typeof makeRuntime>) => boolean>> = {
  "its console has a name": ({ files }) => namesIn(files, "/dev").includes("console"),
  "its console is there": ({ worker }) => worker.words[TERMINAL_BASE + TerminalRow.Master] !== 0,
  "its program has begun": ({ started }) => started.length > 0,
}
for (const [moment, isTime] of Object.entries(MOMENTS))
  test(
    `a runtime ends in the middle of a system's start, whose lock is kept once ${moment}`,
    async () => {
      const made = await runtimeWithLock(IMPATIENT)
      const { runtime, lock } = made
      const booting = settled(runtime.boot(DEAF))
      await lock.keepOnce(() => isTime(made))
      expect(whyOf(await runtime.dispose().catch((error: unknown) => error))).toContain(KEPT)
      expect(await booting).not.toBe("waits")
      expect(runtimeAvailability().state).toBe("free")
      await Bun.sleep(LAST_TRY_MS)
      expect(await lock.isAskedFor()).toBe(false)
    },
    LONG_TEST_MS,
  )
