import { expect, test } from "bun:test"
import { bootstrap, type RuntimeWorkerMessage } from "../browser/worker.js"
import { writeRuntimeDiagnostic } from "../browser/worker/stderr.js"
import { DiagnosticDeadline } from "../core/control/diagnostic.js"
import { EPIPE } from "../core/control/errno.js"
import { VfsOpcode, WORD_OWNER_EPOCH, LaneState, WORD_STATE } from "../vfs/transport/lane-layout.js"
import { preview1CommandModule } from "./fixtures/preview1-command.js"
import { createTestVfsConnection } from "./vfs-test-fs.js"
import {
  readText,
  writeText,
  tryReadA,
  withRelayLanes,
  warmPipe,
  TEST_CAP_MS,
  type RelayLanes,
} from "./fixtures/relay-lanes.js"
import { createKernelLane } from "./fixtures/kernel-lane.js"
import { relayLanePreview1 } from "./fixtures/relay-lane-ops.js"

async function attached(mode: string) {
  const conn = createTestVfsConnection()
  const messages: RuntimeWorkerMessage[] = []
  let output = ""
  const ops: number[] = []
  const control = new Int32Array(conn.client.sab)
  let lost = false
  const original = Atomics.load(control, WORD_OWNER_EPOCH)
  const stream = {
    kind: "terminal" as const,
    read: () => 0,
    write: () => 0,
    tryWrite(chunks: readonly Uint8Array[]) {
      output += new TextDecoder().decode(chunks[0])
      return chunks[0]!.length
    },
    readiness: () => ({ readable: false, writable: true, hangup: false }),
  }
  const run = () =>
    bootstrap(
      {
        module: preview1CommandModule,
        controlGrant: { kind: "unbounded" },
        args: ["test"],
        env: {},
        filesystem: conn.client,
      },
      {
        ...(mode === "custom" ? { stdio: { 2: stream } } : {}),
        run({ wasi, fs }) {
          if (mode === "stale") fs.client.dup2Sync(1, 2)
          if (mode === "owner-loss") {
            const fd = fs.client.openSync("log", { access: "readwrite", create: true })
            fs.client.dup2Sync(fd, 2)
            wasi.descriptors.get(2)
          }
          ops.length = 0
          throw "failure"
        },
      },
      {
        crossOriginIsolated: true,
        postMessage(message) {
          messages.push(message)
          if (message.type === "stderr") output += new TextDecoder().decode(message.data)
        },
      },
      {
        onFilesystemRequest(op) {
          ops.push(op)
        },
        diagnosticClock() {
          if (
            mode === "owner-loss" &&
            !lost &&
            ops.at(-1) === VfsOpcode.CLOSE &&
            Atomics.load(control, WORD_STATE) === LaneState.IDLE
          ) {
            lost = true
            Atomics.store(control, WORD_OWNER_EPOCH, 0)
          }
          return 0
        },
      },
    )
  try {
    await run()
    const reports = messages.filter(
      (m) => m.type === "error" || m.type === "cleanup-error" || m.type === "exit",
    )
    return { output, reports, lost, ops }
  } finally {
    Atomics.store(control, WORD_OWNER_EPOCH, original)
    conn.dispose()
  }
}
for (const mode of ["custom", "default"]) {
  test(
    "a kernel-attached " + mode + " callback gets only its own stderr",
    async () => {
      const { reports, output } = await attached(mode)
      expect(reports).toMatchObject([{ type: "error", code: 1 }])
      expect(output).toBe("failure\n")
      expect(reports[0]).not.toHaveProperty("cleanupErrors")
    },
    TEST_CAP_MS,
  )
}
test(
  "owner loss during final acquisition cannot certify release",
  async () => {
    const { reports, lost, ops } = await attached("owner-loss")
    expect(lost).toBe(true)
    expect(ops.at(-1)).toBe(VfsOpcode.CLOSE)
    expect(reports).toMatchObject([
      { type: "cleanup-error", code: 1, message: expect.stringContaining("attachment lost") },
    ])
  },
  TEST_CAP_MS,
)

async function relayCase(lanes: RelayLanes, cached: boolean, mode: string) {
  const { a, sharedFs, identity } = lanes
  const { read, write, controller } = lanes.pipe()
  await warmPipe(lanes, write)
  a.fs.client.dup2Sync(write, 2)
  const requests: number[] = []
  const lane = createKernelLane(
    { client: sharedFs.connectSibling(identity), dispose() {} },
    relayLanePreview1(),
    {
      sibling: true,
      onRequest(op) {
        requests.push(op)
        if (mode === "lost" && op === VfsOpcode.ENDPOINT_IO) lane.fs.client.notifyOwnerLost()
      },
    },
  )
  try {
    const table = lane.wasi.descriptors
    const install = await lane.fs.relayedEndpoints()
    install(table, { wake: lanes.wake, threaded: true, checkActive() {}, interrupted: () => false })
    if (cached) expect(table.get(2)?.resource.kind).toBe("pipe")
    else expect(table.peek(2)).toBeUndefined()
    if (mode === "closed") expect(a.call("fd_close", read)).toBe(0)
    const fill = "f".repeat(controller.sharedHandle().capacity)
    if (mode === "full") expect(writeText(a, write, fill)).toBe(0)
    const deadline = new DiagnosticDeadline(() => true)
    lane.fs.client.finishWithin(deadline)
    requests.length = 0
    const offer = () => writeRuntimeDiagnostic("failure", { table, fs: lane.fs, deadline })
    const pending = mode === "poison" ? withoutLiveBuiltins(offer) : offer()
    if (mode === "full") expect(readText(a, read, fill.length).text).toBe(fill)
    if (mode === "closed") await expect(pending).rejects.toThrow("write failed (" + -EPIPE + ")")
    if (mode === "lost") {
      await expect(pending).rejects.toThrow("0 confirmed, 8 unconfirmed, 0 never submitted")
      expect(deadline.unresolved).toBeDefined()
      return
    }
    if (mode === "full" || mode === "poison") {
      await pending
      expect(tryReadA(a, read)).toBe("failure\n")
    }
    expect(deadline.unresolved).toBeUndefined()
    expect(requests.filter((op) => op === VfsOpcode.ENDPOINT_IO)).toHaveLength(
      mode === "full" ? 2 : 1,
    )
  } finally {
    lane.dispose()
  }
}
for (const cached of [false, true]) {
  for (const mode of ["full", "closed", "lost", "poison"]) {
    test(
      "diagnostic relay " + mode + " cached=" + cached,
      () => withRelayLanes((lanes) => relayCase(lanes, cached, mode)),
      TEST_CAP_MS,
    )
  }
}

function withoutLiveBuiltins(offer: () => Promise<void>) {
  const savedBigInt = globalThis.BigInt
  const { set, subarray } = Uint8Array.prototype
  const poison = (): never => {
    throw new Error("uncaptured relay conversion or gather")
  }
  try {
    globalThis.BigInt = new Proxy(savedBigInt, { apply: poison })
    Uint8Array.prototype.set = poison
    Uint8Array.prototype.subarray = poison
    return offer()
  } finally {
    globalThis.BigInt = savedBigInt
    Uint8Array.prototype.set = set
    Uint8Array.prototype.subarray = subarray
  }
}
test(
  "a stale opaque binding cannot select the old default callback",
  async () => {
    const { output, reports } = await attached("stale")
    expect(output).toBe("")
    expect(reports).toMatchObject([
      { type: "error", code: 1, cleanupErrors: [expect.stringContaining("unwritten")] },
    ])
  },
  TEST_CAP_MS,
)

test(
  "an exact direct pipe stays on its original local writer",
  () =>
    withRelayLanes(async (lanes) => {
      const { a, aRequests } = lanes
      const { write, read } = lanes.pipe()
      const table = a.wasi.descriptors
      expect(table.renumber(write, 2)).toBe(true)
      const deadline = new DiagnosticDeadline(() => true)
      a.fs.client.finishWithin(deadline)
      aRequests.length = 0
      await writeRuntimeDiagnostic("direct", { table, fs: a.fs, deadline })
      expect(aRequests).toEqual([VfsOpcode.FCNTL_FD])
      expect(tryReadA(a, read)).toBe("direct\n")
    }),
  TEST_CAP_MS,
)
