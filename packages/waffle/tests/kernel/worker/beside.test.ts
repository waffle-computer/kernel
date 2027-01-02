/** A `vfork` parent gets a memory of its own while its child still runs in the one that they share. */
import { expect, spyOn, test } from "bun:test"
import { wholeBeside } from "../../../kernel/worker/instances/beside.ts"
import { type Image, PAGE, type Snapshot } from "../../../kernel/worker/program.ts"
import { makeTask } from "../../../kernel/worker/task/task.ts"

const [SAVED, LIVE] = [1, 2] as const
const proc = makeTask(1, 1, 1, 0)

function borrowed() {
  const all = new Uint8Array(3 * PAGE).fill(LIVE)
  const image = { place: { guest: { all } }, size: { value: 2 } } as unknown as Image
  const parent: Snapshot = {
    proc,
    bytes: new Uint8Array(150).fill(SAVED),
    ranges: [
      { from: 100, end: 200 },
      { from: PAGE, end: PAGE + 50 },
    ],
    pages: 1,
    arena: 0,
    shared: true,
  }
  return { all, image, parent }
}
test("a vfork parent gets its own stack and all else as it is, and its child keeps everything", () => {
  const { all, image, parent } = borrowed()
  const whole = wholeBeside(image, parent)!
  expect(all.every((byte) => byte === LIVE)).toBe(true)
  expect(whole).toMatchObject({
    proc,
    pages: 2,
    shared: false,
    ranges: [{ from: 100, end: 2 * PAGE }],
  })
  const own = Array.from(whole.bytes.subarray(0, 2 * PAGE - 100), (byte, at) =>
    byte === SAVED ? at + 100 : 0,
  ).filter(Boolean)
  expect(own).toHaveLength(150)
  expect([own[0], own[99], own[100], own.at(-1)]).toEqual([100, 199, PAGE, PAGE + 49])
})
test("without room for that nothing has changed", () => {
  const { all, image, parent } = borrowed()
  const slice = spyOn(all, "slice").mockImplementation(() => {
    throw new RangeError("Out of memory")
  })
  expect(wholeBeside(image, parent)).toBeUndefined()
  expect(parent.shared).toBe(true)
  slice.mockImplementation(() => {
    throw new TypeError("something else")
  })
  expect(() => wholeBeside(image, parent)).toThrow("something else")
})
