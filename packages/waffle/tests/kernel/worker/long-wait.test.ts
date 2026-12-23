/** A wait of more than 24.8 days must not spin: `setTimeout` fires at once for a longer time. */
import { expect, test } from "bun:test"
import { bootWith } from "../check.ts"
import { ENV, run } from "../../../kernel/worker/driver.ts"
import { SCRATCH } from "../places.ts"
import { I32 } from "../../../kernel/worker/wasm-code.ts"
import { build, call, constant, DROP } from "./module.ts"

const LONGEST = 2 ** 31 - 1
const YEARS = 300_000_000n
const MONOTONIC = 1
const TIME = 16
const sleepForYears = build({
  imports: [
    {
      module: "runtime_proc",
      name: "clock_nanosleep",
      params: [I32, I32, I32, I32],
      results: [I32],
    },
  ],
  functions: [
    {
      code: constant(MONOTONIC).concat(constant(0), constant(TIME), constant(0), call(0), DROP),
      export: "_start",
    },
  ],
  pages: 1,
  data: [{ at: TIME, bytes: new Uint8Array(new BigInt64Array([YEARS, 0n]).buffer) }],
})

test("a sleep of years asks for no timer that JavaScript cannot keep", async () => {
  const file = `${SCRATCH}/long-wait-${process.pid}.wasm`
  await Bun.write(file, sleepForYears)
  const host = await bootWith(
    [{ id: "long-wait", path: "/bin/long-wait", aliases: [] }],
    () => file,
  )
  await Bun.file(file).delete()
  const real = globalThis.setTimeout
  const waits: number[] = []
  globalThis.setTimeout = ((call: () => void, ms = 0) => {
    waits.push(ms)
    return real(call, ms)
  }) as typeof setTimeout
  void run(host, {
    argv: ["/bin/long-wait"],
    env: ENV,
    cwd: "/",
    stdout: () => {},
    stderr: () => {},
  })
  await Bun.sleep(200)
  globalThis.setTimeout = real
  expect(waits.filter((ms) => ms > LONGEST)).toEqual([])
  // Shorter ones are not the sleep: a Worker that checks programs ends after some idle seconds, for example.
  expect(waits.filter((ms) => ms === LONGEST)).toHaveLength(1)
})
