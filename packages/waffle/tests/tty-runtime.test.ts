import { expect, test } from "bun:test"
import { TTY_MASTER_INGRESS_CAP, TTY_READABLE_CAP } from "../proc/tty/table.js"
import { compileTtyGuests } from "./fixtures/tty-guests.js"
import { runTtyScenarios, TTY_INPUT_CAPACITY, ttyFailures } from "./fixtures/tty-e2e.js"

test("the backpressure scenario's input capacity is the slave's two input queues", () => {
  expect(TTY_INPUT_CAPACITY).toBe(TTY_MASTER_INGRESS_CAP + TTY_READABLE_CAP)
})

/** Each wait in the scenarios has its own hang cap. This one only outlasts a starved machine. */
const SCENARIOS_CAP_MS = 120_000

test(
  "TTY owner scenarios through real process-owner and preview1 Workers",
  async () => {
    const reports = await runTtyScenarios({
      guests: await compileTtyGuests(),
      fsWorker: new URL("../browser/fs-worker.ts", import.meta.url),
      processOwnerWorker: new URL("../browser/process-owner-worker.ts", import.meta.url),
      preview1Worker: new URL("../browser/preview1-worker.ts", import.meta.url).href,
    })
    expect(ttyFailures(reports)).toEqual([])
  },
  SCENARIOS_CAP_MS,
)
