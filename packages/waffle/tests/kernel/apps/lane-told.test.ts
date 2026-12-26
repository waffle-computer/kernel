/** The Worker for lanes is told to stop just when the wait of a program there is over, and its call wants the lock again. */
import { afterEach, expect, test } from "bun:test"
import { SignalMode } from "../../../kernel/abi/wire.ts"
import { Reply } from "../../../kernel/lane/layout.ts"
import { Head, LANES, LOCK_WAITERS, P, PROC_BASE } from "../core.ts"
import { openPrograms, type Programs, REST_MS, SIGNAL, SUSPEND } from "./lane-programs.ts"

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
    program.ask(SUSPEND, 0, 0)
    expect(await program.reply(REST_MS)).toBeUndefined()
    const why = broken.catch((error: Error) => error.message)
    const slot = kernel.find(program.pid)
    const lock = kernel.at.base + Head.LOCK
    let isWaiting = false
    await kernel.whenTaken(() => {
      // The page always leaves this mark too. From here on it is there once somebody waits for the lock.
      Atomics.and(kernel.words, lock, ~LOCK_WAITERS)
      // For a signal with a handler the call wants the lock, and it can only wait for that.
      kernel.words[PROC_BASE + slot * P.WORDS + P.Pending]! |= 1 << USR1
      kernel.wakeProcess(slot)
      for (const end = performance.now() + NEVER_MS; performance.now() < end && !isWaiting;)
        isWaiting = (Atomics.load(kernel.words, lock) & LOCK_WAITERS) !== 0
      // `condemn` itself sets this mark once it has the lock, but the call may get the lock before it.
      kernel.mutex.retire(LANES + 1)
    })
    kernel.condemn(LANES)
    expect(isWaiting).toBe(true)
    const said = await Promise.race([why, Bun.sleep(NEVER_MS).then(() => "it goes on")])
    expect(said).toContain("told to stop")
  },
  HANG_MS,
)
