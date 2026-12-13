import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import {
  RestoreLauncher,
  type RestoreLaunch,
} from "../browser/process-broker/continuation/launch.js"
import type { SpawnReceipts } from "../browser/process-broker/spawn-receipts.js"
import { defaultSharedMemoryPlatform } from "../memory/platform.js"
import { SharedMemoryLedger } from "../memory/reservations.js"
import { RestoreStep } from "../proc/owner/message-types.js"
import type { RestorePayload } from "../proc/owner/service-messages.js"
import type { RuntimeWorkerRequest } from "../browser/worker/contracts.js"
import { PAGE_BYTES } from "../memory/wasm-pages.js"
import { loadContinuationHost } from "./continuation-fork-assets.js"
import { CONTINUATION_DEADLINE_MS, type ContinuationHost } from "./continuation-fork-cases.js"
import { ABORTED, Guest, stopCase } from "./continuation-fork-stop-run.js"
import { testCap } from "./subprocess-caps.js"

const directory = process.env.WAFFLE_CONTINUATION_FIXTURES
const workers = {
  fs: new URL("../browser/fs-worker.ts", import.meta.url).href,
  notification: new URL("../browser/notification-worker.ts", import.meta.url).href,
  processOwner: new URL("../browser/process-owner-worker.ts", import.meta.url).href,
  preview1: new URL("../browser/preview1-worker.ts", import.meta.url).href,
}
const Fault = { CONSTRUCT: "construct", POST: "post", GROW: "grow" } as const
type Fault = (typeof Fault)[keyof typeof Fault]

/** Only alter the restored child's bootstrap, never the source instance. */
function launchProbe(point: Fault) {
  let restoring = false
  let calls = 0
  const cause = new RangeError(`failed at ${point}`)
  function preview1() {
    if (!restoring) return new Worker(workers.preview1, { type: "module" })
    if (point === Fault.CONSTRUCT) {
      calls++
      throw cause
    }
    const worker = new Worker(workers.preview1, { type: "module" })
    const send = worker.postMessage.bind(worker)
    worker.postMessage = (
      request: RuntimeWorkerRequest,
      transfer?: Transferable[] | StructuredSerializeOptions,
    ) => {
      const snapshot = request.continuation?.restore?.snapshot
      if (!Array.isArray(transfer)) return send(request, transfer)
      if (!snapshot) return send(request, transfer)
      calls++
      if (point === Fault.POST) throw cause
      // One extra page exceeds the fixed module's maximum. The real memory.grow must fail.
      const original = snapshot.memory
      const extended = new ArrayBuffer(original.byteLength + PAGE_BYTES)
      new Uint8Array(extended).set(new Uint8Array(original))
      snapshot.memory = extended
      send(
        request,
        transfer.map((buffer) => (buffer === original ? extended : buffer)),
      )
    }
    return worker
  }
  return {
    preview1,
    calls: () => calls,
    construct: () => {
      restoring = true
    },
    message: cause.message,
  }
}

async function verify(point: Fault, host: ContinuationHost) {
  const probe = launchProbe(point)
  const growth = point === Fault.GROW
  const input = host.fixtures["arena-refused"]!
  const source = growth ? { ...host, source: input.bytes, prepared: input.receipt } : host
  const check = stopCase(
    point,
    async (run) => {
      const command = await run.launch(
        Guest.HOOKS,
        { construct: probe.construct },
        growth ? "ENOMEM" : "EAGAIN",
      )
      await run.success(command, Guest.HOOKS)
      expect(probe.calls()).toBe(1)
      const reason = run.reason(run.begun[0]!)
      if (growth) expect(reason).toContain("RangeError")
      else expect(reason).toContain(probe.message)
    },
    ABORTED,
    { runtime: { workers: { ...workers, preview1: probe.preview1 } } },
  )
  await check.run(source)
}

describe.skipIf(!directory)("restore errno at the failing operation", () => {
  for (const point of Object.values(Fault))
    test(
      point,
      async () => {
        const host = await loadContinuationHost(
          workers,
          async (file) => new Uint8Array(await Bun.file(join(directory!, file)).arrayBuffer()),
        )
        await verify(point, host)
      },
      testCap(2, CONTINUATION_DEADLINE_MS),
    )
})

test("refused restore releases its control before rollback", async () => {
  const ledger = new SharedMemoryLedger(defaultSharedMemoryPlatform)
  const reservations = ledger.openRuntime(defaultSharedMemoryPlatform)
  const failed = Promise.withResolvers<void>()
  let control: SharedArrayBuffer | undefined
  const launcher = new RestoreLauncher({
    reservations,
    images: {
      restoreParent: () => ({}) as RestoreLaunch["parent"],
      prepareRestore({ registration }) {
        control = registration.control
        throw new Error("admission refused")
      },
    },
    receipts: {
      prepareRestore: async () =>
        ({ rollback: async () => {} }) as Awaited<ReturnType<SpawnReceipts["prepareRestore"]>>,
    },
    send(event) {
      if (event.kind === RestoreStep.FAILED) failed.resolve()
    },
    report: failed.reject,
  })
  const attempt = {
    root: 1,
    rootPid: 1,
    parentPid: 1,
    pid: 2,
    sourceImage: 1,
    generation: 1,
    id: 1,
    contextKey: 2,
    attachment: false,
  }
  try {
    await launcher.receive({ kind: RestoreStep.BEGIN, attempt })
    await launcher.receive({ kind: RestoreStep.PREPARE, attempt, payload: {} as RestorePayload })
    await failed.promise
    expect(control).toBeDefined()
    expect(reservations.charge("control", control!)?.charged).toBe(false)
  } finally {
    await launcher.dispose()
    reservations.dispose()
  }
})
