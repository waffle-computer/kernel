/** A Worker stands still while it has the kernel's lock, and the runtime ends. */
import { installPrograms } from "../../../../../kernel/page/api/catalog.ts"
import { afterAll, expect, spyOn, test } from "bun:test"
import { runtimeAvailability } from "../../../../../kernel/page/api/start.ts"
import type { PageFiles } from "../../../../../kernel/page/page-files.ts"
import { brokenTable } from "../../../../../kernel/page/own/broken-table.ts"
import { PageProcess } from "../../../../../kernel/page/own/process.ts"
import { LockTaken } from "../../../../../kernel/tables/lock.ts"
import { G } from "../../../../../kernel/tables/layout.ts"
import { LockKeeper } from "../../../lock-keeper.ts"
import { ProgramLoadKind } from "../../../../../proc/types.ts"
import type { RuntimeOptions } from "../../../../../runtime.ts"
import { Errno, isVfsErrnoError } from "../../../../../vfs/errno.ts"
import { VfsErrorCode } from "../../../../../vfs/runtime-error.ts"
import { makeRuntime } from "../fake-worker.ts"
import { startLater } from "../start-later.ts"
import { machineOf } from "./machine.ts"
import { chooseForFile } from "../../../scene.ts"
import { BROKEN, noteBroken, uncaughtIn } from "../../broken-note.ts"

await chooseForFile(afterAll)

/** Nobody else in these tests has this number. */
const HOLDER = 7
const PROGRAM = "/bin/sleep"
/** Longer than the longest pause between two tries. */
const LAST_TRY_MS = 100
const TOO_LONG_MS = 5000
const NO_STREAMS = { stdin: "closed", stdout: "closed", stderr: "closed" } as const
const KEPT = "somebody keeps the lock"
const ENDED = "Error: Runtime was disposed while running a command"

/** The lock of a runtime, which somebody can keep for good. */
class KeptLock {
  constructor(
    private readonly holder: LockKeeper,
    private readonly stopWorker: () => void,
  ) {}
  keep(): void {
    this.stopWorker()
    this.holder.take()
  }
  drop(): void {
    this.holder.drop()
  }
  /** Tries to be the one who has it between two steps of a start. */
  async keepOnce(isTime: () => boolean): Promise<void> {
    while (!isTime()) await new Promise<void>((resolve) => void setImmediate(resolve))
    this.keep()
  }
  isAskedFor(): Promise<boolean> {
    return this.holder.isAskedFor()
  }
}
/** `atOnce` keeps it before the page has made its first call. */
async function startWithLock(options: RuntimeOptions, atOnce = false) {
  const { promise, resolve } = Promise.withResolvers<KeptLock>()
  const programs = { [PROGRAM]: ({ sleep }: { sleep(): Promise<never> }) => sleep() }
  // One that is there before the lock is kept has something to do.
  let stopWorker = (): void => {}
  const made = makeRuntime(programs, options, async (memory, at) => {
    const lock = new KeptLock(new LockKeeper({ memory, at }, HOLDER), () => stopWorker())
    if (atOnce) lock.keep()
    resolve(lock)
  })
  stopWorker = made.stopWorker
  return { ...made, lock: await promise }
}
/** Settled when `lock` is kept after so many steps, before the page does anything else. */
function keepAfter(files: PageFiles, steps: number, lock: KeptLock): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>()
  const keep = (): void => {
    lock.keep()
    resolve()
  }
  const patient = files.patient.bind(files)
  let left = steps
  files.patient = (step) =>
    patient(() => {
      // The step still has the lock when it begins, and gives it back in the same turn.
      if (--left === 0) queueMicrotask(keep)
      return step()
    })
  return promise
}
async function runtimeWithLock(options: RuntimeOptions = {}) {
  const made = await startWithLock(options)
  await made.runtime.filesystem.ready()
  return made
}
const codeOf = (error: unknown): unknown => (error as { readonly code?: unknown }).code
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

test("kill ends a pending start even when another page call waits for the lock first", async () => {
  const { runtime, lock, files } = await runtimeWithLock()
  const mutex = files.lock
  const next = mutex.nextLook.bind(mutex)
  // Skip the eager period so both callers share their first wait.
  using waits = spyOn(mutex, "nextLook").mockImplementation(() => next(-Infinity))
  const waiting = Promise.withResolvers<void>()
  const front = Promise.withResolvers<void>()
  const take = (): void => {
    if (!mutex.tryTake()) throw new LockTaken()
    mutex.drop()
  }
  // Give the command a full wake to notice the kill before the first caller gives up.
  let retries = 2
  const { start } = PageProcess.prototype
  using starting = spyOn(PageProcess.prototype, "start").mockImplementationOnce(function (
    this: PageProcess,
    ...args
  ) {
    lock.keep()
    front.resolve(mutex.whenFree(take, Infinity, () => retries-- === 0))
    const pending = start.call(this, ...args)
    waiting.resolve()
    return pending
  })
  const command = runtime.spawn(PROGRAM, [], NO_STREAMS)
  await waiting.promise
  try {
    expect(starting).toHaveBeenCalledTimes(1)
    expect(waits).toHaveBeenCalledTimes(2)
    const end = await Promise.race([command.kill(), front.promise])
    expect(end).toMatchObject({ exit: null, stopRequested: "kill" })
  } finally {
    lock.drop()
    await front.promise
    await runtime.dispose()
  }
})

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
test("an end that loses changes beside a kept lock says so in one of its errors, with the code of a loss", async () => {
  const machine = machineOf(async () => "A Worker did not end in time.")
  const { runtime, resolve } = startLater({ filesystem: { storage: "opfs", name: "work" } })
  resolve(machine)
  await runtime.filesystem.ready()
  new LockKeeper(machine.files, HOLDER).take()
  const failure = await runtime.dispose().catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(AggregateError)
  const { errors, message } = failure as AggregateError
  expect(errors.map(codeOf)).toEqual([undefined, VfsErrorCode.OwnerLost])
  expect(String(errors[0])).toContain(KEPT)
  expect(message).toContain("A Worker did not end in time.")
})
test("an end after a broken table says only that, without the code of a loss, although changes are lost too", async () => {
  const machine = machineOf(async () => "A Worker did not end in time.")
  const { broken } = machine.kernel
  const { runtime, life, resolve } = startLater({ filesystem: { storage: "opfs", name: "work" } })
  broken.errorOf = brokenTable
  broken.onFound = (error) => life!.onBroken!(error)
  resolve(machine)
  await runtime.filesystem.ready()
  noteBroken(machine.kernel)
  const failure = await runtime.dispose().catch((error: unknown) => error)
  expect(failure).toBe(broken.error)
  expect(String(failure)).toBe(`Error: ${BROKEN}`)
  expect(codeOf(failure)).toBeUndefined()
})
test("a command that was to be killed leaves no error behind when whoever has the lock finds a broken table", async () => {
  const { runtime, started, lock, worker } = await runtimeWithLock()
  const command = runtime.spawn(PROGRAM)
  while (started.length === 0) await Bun.sleep(1)
  lock.keep()
  const uncaught = await uncaughtIn(async () => {
    command.kill().catch(() => {})
    await Bun.sleep(LAST_TRY_MS)
    noteBroken(worker)
    await Bun.sleep(LAST_TRY_MS)
  })
  expect(uncaught).toEqual([])
  await runtime.dispose().catch(() => {})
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
  const program = { path: "/bin/late", source: () => Promise.reject(new Error("nobody runs it")) }
  const installing = installPrograms(runtime, [{ name: "late", programs: [program] }], {
    onLoad: (_, state) => heard.push(state.kind === ProgramLoadKind.ERROR && errnoOf(state.error)),
  }).catch(errnoOf)
  const end = runtime.run("/bin/late").catch(String)
  await endsInVain(made)
  expect(await end).toBe(ENDED)
  expect(await installing).toBe(Errno.ECANCELED)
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
  // The page also asks when it looks for ended programs, but `isAskedFor` can fall between two of these looks.
  const opening = settled(system.openTerminal().ready)
  await endsInVain(made)
  const ends = [settled(system.result), settled(system.forceStop()), reading, opening]
  expect(await Promise.all(ends)).not.toContain("waits")
  expect(await settled(system.result)).toContain("the lock stays taken")
})
/** Some waits for the lock come one after the other here. */
const LONG_TEST_MS = 60_000

test(
  "a booted system says so when its lock is kept after its end, before its runtime ends",
  async () => {
    const { runtime, started, lock, worker, stopWorker } = await runtimeWithLock()
    const system = await runtime.boot(PROGRAM)
    while (started.length === 0) await Bun.sleep(1)
    const terminal = system.openTerminal()
    await terminal.ready
    const unready = system.openTerminal()
    // Its program never notices its end, so the page still waits for that when the lock is kept.
    stopWorker()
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
    const system = await runtime.boot(PROGRAM)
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
/** What the page does for the console in the middle of a start is one step. Whatever comes next waits. */
test(
  "a runtime ends in the middle of a system's start, whose lock is kept after the step for the console",
  async () => {
    const { runtime, files, lock } = await runtimeWithLock(IMPATIENT)
    const kept = keepAfter(files, 1, lock)
    const booting = runtime.boot(PROGRAM).catch(String)
    await kept
    expect(whyOf(await runtime.dispose().catch((error: unknown) => error))).toContain(KEPT)
    expect(await booting).toContain("Runtime is disposed")
    expect(runtimeAvailability().state).toBe("free")
    await Bun.sleep(LAST_TRY_MS)
    expect(await lock.isAskedFor()).toBe(false)
  },
  LONG_TEST_MS,
)
