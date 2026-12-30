/** The Worker for lanes is told to stop just when the wait of a program there is over, and its call wants the lock again. */
import { wakeProcess } from "../wakes.ts"
import { pageFor } from "../check.ts"
import { afterEach, expect, test } from "bun:test"
import { SignalMode } from "../../../kernel/abi/wire.ts"
import { Reply } from "../../../kernel/lane/layout.ts"
import {
  asleepAt,
  LANES,
  P,
  PROC_BASE,
  W,
  WORKER_BASE,
  WorkerState,
} from "../../../kernel/tables/layout.ts"
import { Head, IS_RETIRED, LOCK_WAITERS } from "../../../kernel/tables/store.ts"
import { comes, openPrograms, type Programs, SIGNAL, SUSPEND } from "./lane-programs.ts"

const HANG_MS = 30_000
const USR1 = 10
/** Longer than the Worker needs to notice it. */
const NEVER_MS = 10_000

let lanes: Programs | undefined
afterEach(() => lanes?.close())

test(
  "its loop ends, and doesn't wait for that program",
  async () => {
    lanes = await openPrograms()
    const { host, broken } = lanes
    // The one that has the files, which the end of a program closes.
    const { kernel } = host
    const program = await lanes.begin(0)
    expect(await program.call(SIGNAL, USR1, SignalMode.HANDLE)).toBe(Reply.Done)
    const why = broken.catch((error: unknown) => error)
    expect(program.pid).toBeGreaterThan(0)
    const slot = kernel.find(program.pid)
    expect(slot).toBeGreaterThanOrEqual(0)
    /** Whether the program is in its wait, and what `/proc` would say of its sleep. */
    const wait = () => ({
      isSuspended: kernel.proc(slot, P.Suspended) === 1,
      asleep: kernel.proc(slot, P.Asleep),
    })
    program.ask(SUSPEND, 0, 0)
    const sleeps = (): boolean => {
      const { isSuspended, asleep } = wait()
      return isSuspended && asleep === asleepAt(kernel.proc(slot, P.Wake))
    }
    // A call that only begins wants the lock too, but nothing would have to go on with that one.
    expect(await comes(sleeps)).toBe(true)
    const lock = kernel.at.base + Head.LOCK
    const retired = kernel.at.base + Head.RETIRED + LANES + 1
    let isWaiting = false
    let waitThen: ReturnType<typeof wait> | undefined
    let isRetired = false
    const tellUnderLock = (): void => {
      // The page always leaves this mark too. From here on it is there once somebody waits for the lock.
      Atomics.and(kernel.words, lock, ~LOCK_WAITERS)
      // For a signal with a handler the call wants the lock, and it can only wait for that.
      kernel.words[PROC_BASE + slot * P.WORDS + P.Pending]! |= 1 << USR1
      wakeProcess(kernel, slot)
      for (const end = performance.now() + NEVER_MS; performance.now() < end && !isWaiting;)
        isWaiting = (Atomics.load(kernel.words, lock) & LOCK_WAITERS) !== 0
      waitThen = wait()
      // `condemn` itself sets this mark once it has the lock, but the call may get the lock before it.
      kernel.mutex.retire(LANES + 1)
      isRetired = (Atomics.load(kernel.words, retired) & IS_RETIRED) !== 0
    }
    await kernel.mutex.whenTaken(() => {
      kernel.take()
      try {
        tellUnderLock()
      } finally {
        kernel.mutex.drop()
      }
    })
    pageFor(host.files).page.condemn(LANES)
    // The mark alone already stops the Worker. This is what only the page does.
    expect(kernel.words[WORKER_BASE + LANES * W.WORDS + W.State]).toBe(WorkerState.Dead)
    // It is awake, and still in the same wait.
    expect({ isWaiting, isRetired, ...waitThen }).toEqual({
      isWaiting: true,
      isRetired: true,
      isSuspended: true,
      asleep: 0,
    })
    const said = await Promise.race([why, Bun.sleep(NEVER_MS).then(() => "it goes on")])
    expect(said).toBeInstanceOf(Error)
    // Bun sends a source excerpt and a stack around the actual Worker error.
    expect(said).toMatchObject({
      name: "Error",
      message: expect.stringMatching(/^error: this Worker was told to stop$/m),
    })
    // The call that wanted the lock got no answer.
    expect(await program.reply(1)).toBeUndefined()
  },
  HANG_MS,
)
