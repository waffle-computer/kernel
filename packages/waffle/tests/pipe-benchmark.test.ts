import { expect, test } from "bun:test"
import { GuestClose } from "./fixtures/guest-close.js"
import { benchmarkPipes, Readers } from "./fixtures/pipe-benchmark-setup.js"
import { inWorkers } from "./fixtures/pipe-benchmark-workers.js"

const TEST_CAP_MS = 60_000

/** Count the trusted Bun events independently of the benchmark's exit observer. */
function watchGroup() {
  const workers: Worker[] = []
  const closed = new Set<Worker>()
  function create() {
    const worker = new Worker(new URL("./fixtures/pipe-benchmark-worker.ts", import.meta.url))
    workers.push(worker)
    worker.addEventListener(
      "close",
      (event) => {
        if (event.isTrusted) closed.add(worker)
      },
      { once: true },
    )
    return worker
  }
  return { workers, closed, create }
}

test(
  "a sample joins both readers and the writer before returning",
  async () => {
    const pipes = benchmarkPipes(Readers.Competing)
    const group = watchGroup()
    try {
      const { readers, writer } = pipes.open()
      const tasks = readers.map((reader) => ({ steps: [reader.handle()], bytes: 1, count: 1 }))
      tasks.push({ steps: [writer.handle()], bytes: 2, count: 1 })
      const sample = await inWorkers(tasks, group.create)
      expect(sample.cpuMs).toBeNumber()
      expect(group.closed.size).toBe(3)
      expect(writer.unreadBytes()).toBe(0)
    } finally {
      pipes.dispose()
    }
  },
  TEST_CAP_MS,
)

test(
  "a premature close rejects the sample and joins the blocked peer",
  async () => {
    const pipes = benchmarkPipes(Readers.Competing)
    const group = watchGroup()
    const create = () => {
      const worker = group.create()
      if (group.workers.length === 2)
        worker.addEventListener("message", () => worker.terminate(), { once: true })
      return worker
    }
    try {
      // Neither reader can finish. Only the second Worker's exit can end this run.
      const { readers } = pipes.open()
      const tasks = readers.map((reader) => ({ steps: [reader.handle()], bytes: 1, count: 1 }))
      await expect(inWorkers(tasks, create)).rejects.toThrow("exited early")
      expect(group.closed.size).toBe(2)
    } finally {
      pipes.dispose()
    }
  },
  TEST_CAP_MS,
)

const empty = { steps: [], bytes: 1, count: 1 }

test(
  "construction failure still joins every Worker already created",
  async () => {
    const group = watchGroup()
    const create = () => {
      if (group.workers.length === 2) throw new Error("cannot start third Worker")
      return group.create()
    }
    await expect(inWorkers([empty, empty, empty], create)).rejects.toThrow("cannot start third")
    expect(group.closed.size).toBe(2)
  },
  TEST_CAP_MS,
)

test("a missing close fails cleanup and detaches its observer", async () => {
  class MissingClose extends GuestClose {
    detached = false
    stopped = false
    postMessage() {
      throw new Error("cannot publish task")
    }
    terminate() {
      this.stopped = true
    }
    override removeEventListener(type: string, listener: (event: Event) => void) {
      super.removeEventListener(type, listener)
      this.detached = true
    }
  }
  const worker = new MissingClose()
  await expect(inWorkers([empty], () => worker as unknown as Worker, 10)).rejects.toThrow(
    "pipe Worker exit",
  )
  expect(worker.stopped).toBe(true)
  expect(worker.detached).toBe(true)
})
