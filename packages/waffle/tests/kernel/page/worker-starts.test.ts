/** When a page tries again to start a Worker that did not start. */
import { expect, test } from "bun:test"
import { WorkerFailure, WorkerStarts } from "../../../kernel/page/worker-starts.ts"

const NO_SCRIPT = new WorkerFailure("Worker 1: its script did not load")
/** What browsers say. Of an error in a Worker, the page only has the text. */
const NO_MEMORY = [
  new RangeError("Array buffer allocation failed"),
  new WorkerFailure(
    "Worker 1: Uncaught RangeError: WebAssembly.Memory(): could not allocate memory",
  ),
  new WorkerFailure("Worker 1: Out of memory"),
]

test("a script that did not load is asked for again after a pause", async () => {
  const starts = new WorkerStarts()
  expect(starts.isPossible).toBe(true)
  starts.failed(NO_SCRIPT)
  expect(starts.isPossible).toBe(false)
  while (!starts.isPossible) await Bun.sleep(10)
})
test("the pause grows with each failure, and is short again after a success", async () => {
  const starts = new WorkerStarts()
  for (let failures = 0; failures < 5; failures++) starts.failed(NO_SCRIPT)
  // The first pause is over long before the fifth one.
  await Bun.sleep(300)
  expect(starts.isPossible).toBe(false)
  starts.succeeded()
  expect(starts.isPossible).toBe(true)
})
test.each(NO_MEMORY)("after %p, another Worker is possible once one has ended", (error) => {
  const starts = new WorkerStarts()
  starts.failed(error)
  expect(starts.isPossible).toBe(false)
  starts.freed()
  expect(starts.isPossible).toBe(true)
})
test("a page that has to be loaded again starts no more", () => {
  const starts = new WorkerStarts()
  starts.isOver = true
  starts.freed()
  starts.succeeded()
  expect(starts.isPossible).toBe(false)
})
