/** A Worker stands still while it has the kernel's lock, and the runtime ends. */
import { expect, test } from "bun:test"
import { Head, Kernel, LOCK_WAITERS } from "../../../core.ts"
import { makeRuntime } from "../fake-worker.ts"

/** Nobody else in these tests has this number. */
const HOLDER = 7
const PROGRAM = "/bin/sleep"
/** Longer than the longest pause between two tries. */
const LAST_TRY_MS = 100
const LOOK_MS = 200
const NO_STREAMS = { stdin: "closed", stdout: "closed", stderr: "closed" } as const
const ENDED = "Error: Runtime was disposed while running a command"

/** The lock of a runtime, which somebody can keep for good. */
class KeptLock {
  constructor(
    private readonly holder: Kernel,
    private readonly words: Int32Array,
  ) {}
  keep(): void {
    this.holder.mutex.take()
  }
  /** Whoever asks for it leaves a mark in its word. */
  async isAskedFor(): Promise<boolean> {
    Atomics.and(this.words, Head.LOCK, ~LOCK_WAITERS)
    await Bun.sleep(LOOK_MS)
    return (Atomics.load(this.words, Head.LOCK) & LOCK_WAITERS) !== 0
  }
}
async function runtimeWithLock() {
  const { promise, resolve } = Promise.withResolvers<KeptLock>()
  const programs = { [PROGRAM]: ({ sleep }: { sleep(): Promise<never> }) => sleep() }
  const made = makeRuntime(programs, {}, async (memory, at) => {
    const words = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
    resolve(new KeptLock(new Kernel(memory, at, HOLDER), words))
  })
  await made.runtime.filesystem.ready()
  return { ...made, lock: await promise }
}
async function endsInVain({ runtime, lock }: Awaited<ReturnType<typeof runtimeWithLock>>) {
  expect(await lock.isAskedFor()).toBe(true)
  await expect(runtime.dispose()).rejects.toThrow("somebody keeps the lock")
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
test("nor does one that was to open its program", async () => {
  const made = await runtimeWithLock()
  made.lock.keep()
  const end = made.runtime.run(PROGRAM, [], NO_STREAMS).catch(String)
  await endsInVain(made)
  expect(await end).toBe(ENDED)
})
