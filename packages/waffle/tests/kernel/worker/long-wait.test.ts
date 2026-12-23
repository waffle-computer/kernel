/** A wait of more than 24.8 days must not spin: `setTimeout` fires at once for a longer time. */
import { expect } from "bun:test"
import { boot, bootWith } from "../check.ts"
import { ENV, run, sh } from "../../../kernel/worker/driver.ts"
import { NAP_MS, putNap } from "./nap.ts"
import { FIXTURES } from "../places.ts"
import { testFixture, testPrograms } from "../program-tests.ts"

const LONGEST = 2 ** 31 - 1

testFixture("a sleep of years asks for no timer that JavaScript cannot keep", async () => {
  const host = await bootWith(
    [{ id: "long-wait", path: "/bin/long-wait", aliases: [] }],
    (id) => `${FIXTURES}/${id}.wasm`,
  )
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
testPrograms("a sleep asks for no part of a millisecond, which a timer drops", async () => {
  const host = await boot()
  await putNap(host)
  await sh(host, "nap")
  const real = globalThis.setTimeout
  const waits: number[] = []
  globalThis.setTimeout = ((call: () => void, ms = 0) => {
    waits.push(ms)
    return real(call, ms)
  }) as typeof setTimeout
  try {
    const { status } = await sh(host, "nap && nap")
    expect(status).toBe(0)
  } finally {
    globalThis.setTimeout = real
  }
  const naps = waits.filter((ms) => Math.abs(ms - NAP_MS) < 1)
  expect(naps).toHaveLength(2)
  expect(naps.filter((ms) => !Number.isInteger(ms))).toEqual([])
})
