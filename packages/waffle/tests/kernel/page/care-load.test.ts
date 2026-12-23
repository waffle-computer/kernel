/** The page's code that comes after the first command, when its download fails. */
import { expect, spyOn, test } from "bun:test"
import type { Care } from "../../../kernel/page/care.ts"
import { Runtime } from "../../../kernel/page/runtime.ts"
import type { FromWorker, ToWorker } from "../../../kernel/worker/start-worker.ts"

const OVER = { status: 0, err: "", marks: [] }

/** What these tests use of a runtime. The first Worker's messages come from the test. */
interface PlayedRuntime extends Pick<Runtime, "sh" | "stop"> {
  receive(message: FromWorker): void
}

/** A runtime whose Worker is played here, so none is started. */
function runtimeWith(load: () => Promise<{ Care: new () => Pick<Care, "stop"> }>) {
  const sent: ToWorker[] = []
  let ended = 0
  const first = { postMessage: (message: ToWorker) => sent.push(message), terminate: () => ended++ }
  const runtime = Object.assign(Object.create(Runtime.prototype) as object, {
    options: { warm: { programs: [] } },
    load,
    first,
    more: new Map(),
    waiting: new Map(),
    answers: new Map(),
    nextId: 0,
    pageLock: { release: () => {} },
  }) as unknown as PlayedRuntime
  const command = async (id: number): Promise<number> => {
    const result = runtime.sh([])
    runtime.receive({ id, ...OVER })
    return (await result).status
  }
  return { runtime, command, sent, ended: () => ended }
}

test("a failed download is reported, and asked for again when the next command is over", async () => {
  const errors = spyOn(console, "error").mockImplementation(() => {})
  try {
    const failure = new TypeError("Failed to fetch dynamically imported module")
    const outcomes = [failure, undefined]
    let [loads, stops] = [0, 0]
    class PlayedCare {
      async stop(): Promise<void> {
        stops++
      }
    }
    const { runtime, command, sent, ended } = runtimeWith(async () => {
      const outcome = outcomes[loads++]
      if (outcome) throw outcome
      return { Care: PlayedCare }
    })
    expect(await command(0)).toBe(0)
    await Bun.sleep(0)
    expect(errors.mock.calls.map(([, error]) => error)).toEqual([failure])
    expect(await command(1)).toBe(0)
    expect(await command(2)).toBe(0)
    expect(loads).toBe(2)
    expect(sent.filter((message) => "warm" in message)).toHaveLength(1)
    await runtime.stop()
    expect([stops, ended()]).toEqual([1, 1])
  } finally {
    errors.mockRestore()
  }
})

test("a runtime whose download failed still stops", async () => {
  const errors = spyOn(console, "error").mockImplementation(() => {})
  try {
    const { runtime, command, ended } = runtimeWith(() => Promise.reject(new Error("gone")))
    await command(0)
    await runtime.stop()
    expect(ended()).toBe(1)
  } finally {
    errors.mockRestore()
  }
})
