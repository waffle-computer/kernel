/** The Worker for lanes is told to stop just when the wait of a program there is over, and its call wants the lock again. */
import { afterEach, expect, test } from "bun:test"
import { Head, LANES, LOCK_WAITERS } from "../core.ts"
import { openPrograms, type Programs, REST_MS, SUSPEND } from "./lane-programs.ts"

const HANG_MS = 30_000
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
    program.ask(SUSPEND, 0)
    expect(await program.reply(REST_MS)).toBeUndefined()
    const why = broken.catch((error: Error) => error.message)
    const lock = kernel.at.base + Head.LOCK
    let isWaiting = false
    await kernel.whenTaken(() => {
      kernel.wakeProcess(kernel.find(program.pid))
      // The page has the lock, so the call can only wait for it.
      for (const end = performance.now() + NEVER_MS; performance.now() < end && !isWaiting;)
        isWaiting = (Atomics.load(kernel.words, lock) & LOCK_WAITERS) !== 0
      kernel.condemn(LANES)
    })
    expect(isWaiting).toBe(true)
    const said = await Promise.race([why, Bun.sleep(NEVER_MS).then(() => "it goes on")])
    expect(said).toContain("told to stop")
  },
  HANG_MS,
)
