import { SLOT_GEN, SLOT_WORDS } from "../vfs/kernel/slot-table.js"
import { expect, test, onTestFinished } from "bun:test"
import { bootstrap, type RuntimeWorkerMessage } from "../browser/worker.js"
import { DiagnosticDeadline, DIAGNOSTIC_STALL_TIMEOUT_MS } from "../core/control/diagnostic.js"
import {
  LaneState,
  VfsOpcode,
  WORD_REQUEST_INCARNATION,
  WORD_STATE,
} from "../vfs/transport/lane-layout.js"
import { waitDiagnosticReply } from "../vfs/transport/diagnostic-wait.js"
import { createSiblingVfsIdentity, VfsRuntimeClient } from "../vfs/runtime-bridge.js"
import {
  createTestVfsConnection,
  connectTestVfsIdentity,
  holdTestVfsWorker,
  startTestVfsWorker,
} from "./vfs-test-fs.js"
import { preview1CommandModule } from "./fixtures/preview1-command.js"
import { testCap } from "./subprocess-caps.js"

for (const stop of ["authorization", "close", "none", "closed"]) {
  test(
    "nonthreaded diagnostic release with " + stop + " stalled or refused",
    async () => {
      const connection = createTestVfsConnection()
      const sibling = connectTestVfsIdentity(createSiblingVfsIdentity(connection.client))
      const peer = new VfsRuntimeClient(sibling.client)
      let resume: (() => void) | undefined
      onTestFinished(() => {
        resume?.()
        peer.dispose()
        sibling.dispose()
        connection.dispose()
      })
      const messages: RuntimeWorkerMessage[] = []
      const requests: number[] = []
      let active = false
      let now = 0
      const ctrl = new Int32Array(connection.client.sab)
      await bootstrap(
        {
          module: preview1CommandModule,
          controlGrant: { kind: "unbounded" },
          args: ["test"],
          env: {},
          filesystem: connection.client,
        },
        {
          run({ fs, wasi }) {
            const fd = fs.client.openSync("log", { access: "readwrite", create: true })
            fs.client.dup2Sync(fd, 2)
            wasi.descriptors.get(2)
            if (stop === "closed") fs.client.closeFdSync(2)
            if (stop === "authorization") resume = holdTestVfsWorker()
            active = true
            throw "failed"
          },
        },
        {
          crossOriginIsolated: true,
          postMessage(message) {
            messages.push(message)
          },
        },
        {
          diagnosticClock() {
            if (
              stop === "close" &&
              !resume &&
              requests.at(-1) === VfsOpcode.CLOSE &&
              Atomics.load(ctrl, WORD_STATE) === LaneState.IDLE
            )
              resume = holdTestVfsWorker()
            return now
          },
          onFilesystemRequest(op) {
            if (!active) return
            requests.push(op)
            if (resume) now = DIAGNOSTIC_STALL_TIMEOUT_MS
          },
        },
      )
      const stalled = stop === "authorization" || stop === "close"
      const reports = messages.filter(
        (m) => m.type === "cleanup-error" || m.type === "error" || m.type === "exit",
      )
      expect(reports).toMatchObject([{ type: stalled ? "cleanup-error" : "error", code: 1 }])
      if (stalled) {
        expect(resume).toBeDefined()
        expect(requests.at(-1)).toBe(
          stop === "authorization" ? VfsOpcode.FCNTL_FD : VfsOpcode.CLOSE_MANY,
        )
        expect(Atomics.load(ctrl, WORD_STATE)).toBe(LaneState.IDLE)
        expect(reports[0]).toMatchObject({ message: expect.stringContaining("withdrawn") })
        resume!()
        resume = undefined
        await startTestVfsWorker()
      }
      if (stop === "none") expect(reports[0]).not.toHaveProperty("cleanupErrors")
      const fd = peer.client.openSync("log", { access: "read" })
      const bytes = new Uint8Array(128)
      const n = peer.client.readvSync(fd, [bytes])
      expect(new TextDecoder().decode(bytes.subarray(0, n))).toBe(
        stop === "authorization" || stop === "closed" ? "" : "failed\n",
      )
      peer.client.closeFdSync(fd)
    },
    testCap(),
  )
}

for (const state of ["claimed", "late", "replaced", "lost-wake"]) {
  test("expiration leaves the original VFS request " + state, () => {
    const ctrl = new Int32Array(new SharedArrayBuffer(4096))
    Atomics.store(ctrl, WORD_STATE, LaneState.IN_PROGRESS)
    Atomics.store(ctrl, WORD_REQUEST_INCARNATION, 7)
    let cancel = 0,
      abandon = 0,
      now = 0
    const budget = new DiagnosticDeadline(
      () => true,
      () => {
        if (now && state === "replaced") Atomics.store(ctrl, WORD_REQUEST_INCARNATION, 8)
        if (now && state === "lost-wake") Atomics.store(ctrl, WORD_STATE, LaneState.DONE)
        return now
      },
    )
    now = DIAGNOSTIC_STALL_TIMEOUT_MS
    budget.submitting(12)
    const wait = () =>
      waitDiagnosticReply(
        ctrl,
        undefined,
        7,
        budget,
        () => true,
        () => {
          cancel++
          if (state === "late") Atomics.store(ctrl, WORD_STATE, LaneState.DONE)
        },
        () => {
          abandon++
        },
      )
    if (state === "late" || state === "lost-wake") {
      expect(wait()).toBe(LaneState.DONE)
      expect(abandon).toBe(0)
    } else {
      expect(wait).toThrow()
      expect(abandon).toBe(1)
      expect(budget.uncertain).toBe(12)
      expect(Atomics.load(ctrl, WORD_STATE)).toBe(LaneState.IN_PROGRESS)
    }
    expect(cancel).toBe(state === "claimed" || state === "late" ? 1 : 0)
  })
}

test(
  "cold fd 2 lookup expires before a first stable slot, with no later publication",
  async () => {
    const connection = createTestVfsConnection()
    const slots = new Int32Array(connection.client.slotTable)
    const gen = 2 * SLOT_WORDS + SLOT_GEN
    let restore: (() => void) | undefined
    let resume: (() => void) | undefined
    let now = 0
    const reports: RuntimeWorkerMessage[] = []
    const ops: number[] = []
    try {
      await bootstrap(
        {
          module: preview1CommandModule,
          controlGrant: { kind: "unbounded" },
          args: ["test"],
          env: {},
          filesystem: connection.client,
        },
        {
          run() {
            resume = holdTestVfsWorker()
            const initial = Atomics.add(slots, gen, 1)
            restore = () => {
              Atomics.store(slots, gen, initial)
            }
            throw "cold failure"
          },
        },
        {
          crossOriginIsolated: true,
          postMessage(m) {
            if (m.type === "cleanup-error" || m.type === "error" || m.type === "exit")
              reports.push(m)
          },
        },
        {
          diagnosticClock() {
            if (!now)
              queueMicrotask(() => {
                now = DIAGNOSTIC_STALL_TIMEOUT_MS
              })
            return now
          },
          onFilesystemRequest(op) {
            if (restore) ops.push(op)
          },
        },
      )
      expect(reports).toMatchObject([
        { type: "cleanup-error", code: 1, message: expect.stringContaining("no progress") },
      ])
      expect(ops).toEqual([])
    } finally {
      restore?.()
      resume?.()
      await startTestVfsWorker()
      connection.dispose()
    }
  },
  testCap(),
)
