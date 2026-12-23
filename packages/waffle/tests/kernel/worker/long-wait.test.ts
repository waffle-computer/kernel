/** A wait of more than 24.8 days must not spin: `setTimeout` fires at once for a longer time. */
import { expect } from "bun:test"
import { bootWith } from "../check.ts"
import { ENV, run } from "../../../kernel/worker/driver.ts"
import { FIXTURES } from "../places.ts"
import { testFixture } from "../program-tests.ts"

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
