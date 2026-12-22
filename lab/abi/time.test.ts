import { expect, test } from "bun:test"
import { msOf, newTime, setMs, timeOfNs, writeTime } from "./time.ts"

const SECOND = 1_000_000_000n
/** Around each place where a sum in two halves could go wrong, and the ends of 64 bits. */
const EDGES = [0n, 1n, SECOND, 2n ** 32n, 2n ** 41n, 65_536n * SECOND, 2n ** 31n * SECOND, 2n ** 32n * SECOND, 2n ** 53n, 1_700_000_000_123_456_789n]
const TIMES = EDGES.flatMap((edge) => [edge - 1n, edge, edge + 1n, -edge, -edge - 1n]).concat(-(2n ** 63n), 2n ** 63n - 1n)

test("a time comes out as it went in, to the nanosecond", () => {
  const view = new DataView(new ArrayBuffer(8))
  const random = Array.from({ length: 100_000 }, () => BigInt.asIntN(64, (BigInt(Math.floor(Math.random() * 2 ** 32)) << 32n) | BigInt(Math.floor(Math.random() * 2 ** 32))))
  for (const ns of TIMES.concat(random)) {
    const { seconds, nanos } = timeOfNs(ns)
    expect(nanos >= 0 && nanos < 1e9 && Number.isInteger(seconds)).toBe(true)
    writeTime(view, 0, seconds, nanos)
    if (view.getBigInt64(0, true) !== ns) throw new Error(`${ns} came out as ${view.getBigInt64(0, true)}`)
  }
})
test("the clock's milliseconds", () => {
  const time = newTime()
  setMs(time, 1_700_000_000_123)
  expect(time).toEqual({ seconds: 1_700_000_000, nanos: 123_000_000 })
  setMs(time, -1)
  expect(time).toEqual({ seconds: -1, nanos: 999_000_000 })
  expect(msOf(time)).toBe(-1)
})
