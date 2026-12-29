import { afterAll, expect, test } from "bun:test"
import { G, NONE, W, WORKER_BASE, WorkerState } from "../core.ts"
import { chooseForFile } from "../scene.ts"
import { beginWorker, demandWorker, finishJob, nextJob, queuedJobs, roomForWorkers, setRoom, setSpare } from "../worker-jobs.ts"
import { makeWorld } from "../world.ts"

await chooseForFile(afterAll)

test("a Worker may find an empty queue but cannot finish the missing job", () => {
  const { kernel } = makeWorld()
  beginWorker(kernel)
  const slot = nextJob(kernel)
  expect(slot).toBe(NONE)
  expect(() => finishJob(kernel, slot)).toThrow("no job for this Worker")
  expect(queuedJobs(kernel)).toBe(0)
})

test("a request for a spare Worker leaves the other Worker rows alone", () => {
  const { kernel } = makeWorld()
  const { words, worker } = kernel
  const here = WORKER_BASE + worker * W.WORDS
  const next = here + W.WORDS
  const state = words[next + W.State]
  beginWorker(kernel)
  expect(words[here + W.State]).toBe(WorkerState.Idle)
  setRoom(kernel, 2)
  setSpare(kernel, true)
  const before = Atomics.load(words, G.Demand)
  demandWorker(kernel)
  expect(Atomics.load(words, G.Demand)).toBe(before + 1)
  expect(roomForWorkers(kernel)).toBe(2)
  expect(words[here + W.Spare]).toBe(1)
  expect(words[next + W.Spare]).toBe(0)
  setSpare(kernel, false)
  expect(words[here + W.Spare]).toBe(0)
  expect(words[next + W.State]).toBe(state)
})
