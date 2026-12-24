/** A wait of more than 24.8 days must not spin: `setTimeout` fires at once for a longer time. */
import { expect, spyOn, test } from "bun:test"
import { bootReleased, bootWith } from "../check.ts"
import { ENV, run, sh } from "../../../kernel/worker/driver.ts"
import { SCRATCH } from "../places.ts"
import { testReleased } from "../program-tests.ts"
import { NAP_MS, putNap, sleeper } from "./nap.ts"

const LONGEST = 2 ** 31 - 1
const YEARS = 300_000_000n

const HANG_MS = 60_000

/** Has `onTimer` begin each timer until it goes out of scope. It gets the real `setTimeout`. */
function replaceTimers(
  onTimer: (real: typeof setTimeout, call: () => void, ms: number) => Timer,
): Disposable {
  const real = globalThis.setTimeout
  const timers = spyOn(globalThis, "setTimeout")
  timers.mockImplementation(((call: () => void, ms = 0) =>
    onTimer(real, call, ms)) as typeof setTimeout)
  return { [Symbol.dispose]: () => timers.mockRestore() }
}

test(
  "a sleep of years asks for no timer that JavaScript cannot keep",
  async () => {
    const file = `${SCRATCH}/long-wait-${process.pid}.wasm`
    await Bun.write(file, sleeper(YEARS))
    const host = await bootWith(
      [{ id: "long-wait", path: "/bin/long-wait", aliases: [] }],
      () => file,
    )
    await Bun.file(file).delete()
    const asleep = Promise.withResolvers<void>()
    // Shorter ones are not the sleep: a Worker that checks programs ends after some idle seconds, for example.
    const long: number[] = []
    using _timers = replaceTimers((real, call, ms) => {
      if (ms >= LONGEST) {
        long.push(ms)
        asleep.resolve()
      }
      return real(call, ms)
    })
    void run(host, {
      argv: ["/bin/long-wait"],
      env: ENV,
      cwd: "/",
      stdout: () => {},
      stderr: () => {},
    })
    await asleep.promise
    // One that fires at once would be asked for again and again.
    await Bun.sleep(50)
    expect(long).toEqual([LONGEST])
  },
  HANG_MS,
)
testReleased(
  "a sleep asks for no part of a millisecond, which a timer drops",
  async () => {
    const host = await bootReleased()
    await putNap(host)
    await sh(host, "nap")
    // The kernel asks for what is left of a sleep. This clock moves only when a timer ends, so that is always the whole sleep,
    // however long the computer takes to get there.
    let now = performance.now()
    using _clock = spyOn(performance, "now").mockImplementation(() => now)
    const waits: number[] = []
    using _timers = replaceTimers((real, call, ms) => {
      waits.push(ms)
      const end = now + ms
      return real(() => {
        now = Math.max(now, end)
        call()
      }, ms)
    })
    const { status } = await sh(host, "nap && nap")
    expect(status).toBe(0)
    const naps = waits.filter((ms) => Math.abs(ms - NAP_MS) < 1)
    expect(naps).toEqual([Math.ceil(NAP_MS), Math.ceil(NAP_MS)])
  },
  HANG_MS,
)
