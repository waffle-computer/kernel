import { expect, test, onTestFinished } from "bun:test"
import { writeRuntimeDiagnostic } from "../browser/worker/stderr.js"
import { DiagnosticDeadline } from "../core/control/diagnostic.js"
import { RIGHT_FD_ALLOCATE } from "../core/rights.js"
import { createSiblingVfsIdentity, VfsRuntimeClient } from "../vfs/runtime-bridge.js"
import { VfsOpcode, LaneState, WORD_STATE } from "../vfs/transport/lane-layout.js"
import { createTestVfsConnection, connectTestVfsIdentity } from "./vfs-test-fs.js"
import { createKernelLane } from "./fixtures/kernel-lane.js"
import { openLane, relayLanePreview1 } from "./fixtures/relay-lane-ops.js"
import { withTtyLanes } from "./fixtures/tty-lanes.js"
import { TEST_CAP_MS } from "./fixtures/relay-lanes.js"

function files() {
  const connection = createTestVfsConnection()
  const requests: number[] = []
  const lane = createKernelLane(connection, relayLanePreview1(), {
    threaded: true,
    onRequest: (op) => requests.push(op),
  })
  const sibling = connectTestVfsIdentity(createSiblingVfsIdentity(connection.client))
  const peer = new VfsRuntimeClient(sibling.client)
  onTestFinished(() => {
    lane.dispose()
    peer.dispose()
    sibling.dispose()
  })
  const original = peer.client.openSync("original", {
    access: "readwrite",
    create: true,
    append: true,
  })
  const successor = peer.client.openSync("successor", { access: "readwrite", create: true })
  peer.client.dup2Sync(original, 2)
  requests.length = 0
  return { lane, original, successor, peer: peer.client, requests }
}

for (const when of ["format", "authorized", "redup"]) {
  test(
    "an append diagnostic keeps the original OFD through " + when,
    async () => {
      const { lane, peer, original, successor, requests } = files()
      const { fs, wasi } = lane
      const replacement = when === "redup" ? original : successor
      let changed = false
      const change = () => {
        if (changed) return
        changed = true
        peer.dup2Sync(replacement, 2)
      }
      const deadline = new DiagnosticDeadline(
        () => true,
        () => {
          if (
            when === "authorized" &&
            requests.at(-1) === VfsOpcode.FCNTL_FD &&
            Atomics.load(fs.client.view.ctrl, WORD_STATE) === LaneState.IDLE
          )
            change()
          return 0
        },
      )
      fs.client.finishWithin(deadline)
      const error = {
        toString() {
          if (when !== "authorized") change()
          return "failed"
        },
      }
      const pending = writeRuntimeDiagnostic(error, { table: wasi.descriptors, fs, deadline })
      if (when === "authorized") await pending
      else await expect(pending).rejects.toThrow("7 of 7 diagnostic bytes unwritten")
      expect(changed).toBe(true)
      expect(peer.seekSync(successor, 0n, "current")).toBe(0n)
      expect(peer.seekSync(original, 0n, "current")).toBe(when === "authorized" ? 7n : 0n)
      const bytes = new Uint8Array(16)
      expect(peer.readvSync(successor, [bytes], 0n)).toBe(0)
      const n = peer.readvSync(original, [bytes], 0n)
      expect(new TextDecoder().decode(bytes.subarray(0, n))).toBe(
        when === "authorized" ? "failed\n" : "",
      )
      expect(requests).toEqual(when === "authorized" ? [VfsOpcode.FCNTL_FD, VfsOpcode.WRITE] : [])
    },
    TEST_CAP_MS,
  )
}

test(
  "a write-like allocation grant cannot authorize stderr",
  async () => {
    const { lane, peer, requests } = files()
    const opened = openLane(lane, "allocation", { oflags: 1, rights: RIGHT_FD_ALLOCATE })
    expect(opened.errno).toBe(0)
    peer.dup2Sync(opened.fd, 2)
    const deadline = new DiagnosticDeadline(() => true)
    lane.fs.client.finishWithin(deadline)
    requests.length = 0
    await expect(
      writeRuntimeDiagnostic("failure", { table: lane.wasi.descriptors, fs: lane.fs, deadline }),
    ).rejects.toThrow("8 of 8 diagnostic bytes unwritten")
    expect(requests).toEqual([VfsOpcode.FCNTL_FD])
    expect(peer.seekSync(opened.fd, 0n, "end")).toBe(0n)
  },
  TEST_CAP_MS,
)

for (const progress of [0, 3]) {
  for (const replacement of ["same description", "different slave", "file"]) {
    test(
      "a PTY diagnostic stops after " + progress + " bytes on replacement by " + replacement,
      () =>
        withTtyLanes(async ({ a, openPty, aRequests }) => {
          const first = openPty()
          const second = openPty()
          const client = a.fs.client
          const file = client.openSync("new", { access: "readwrite", create: true })
          const next = replacement === "file" ? file : second.slave
          client.dup2Sync(first.slave, 2)
          const deadline = new DiagnosticDeadline(() => true)
          client.finishWithin(deadline)
          const accepted: number[] = []
          let calls = 0
          aRequests.length = 0
          const pending = writeRuntimeDiagnostic("failed", {
            table: a.wasi.descriptors,
            fs: a.fs,
            deadline,
            terminal(slot, data) {
              calls++
              expect(slot.endpointId).toBe(first.slaveId)
              accepted.push(...data.slice(0, progress))
              const replace = () =>
                client.dup2Sync(replacement === "same description" ? first.slave : next, 2)
              if (progress) replace()
              else queueMicrotask(replace)
              return progress || -6
            },
          })
          await expect(pending).rejects.toThrow(
            String(7 - progress) + " of 7 diagnostic bytes unwritten",
          )
          expect(calls).toBe(1)
          expect(new TextDecoder().decode(Uint8Array.from(accepted))).toBe(
            "failed".slice(0, progress),
          )
          expect(aRequests.filter((op) => op === VfsOpcode.FCNTL_FD)).toHaveLength(1)
          expect(aRequests).not.toContain(VfsOpcode.DESCRIBE_SLOT)
          expect(client.seekSync(file, 0n, "current")).toBe(0n)
        }),
      TEST_CAP_MS,
    )
  }
}

test(
  "private authorization and a multi-frame write ignore replaced guest builtins",
  async () => {
    const { lane, peer, original, requests } = files()
    const deadline = new DiagnosticDeadline(() => true)
    lane.fs.client.finishWithin(deadline)
    const originalBigInt = globalThis.BigInt
    const { slice, subarray, set } = Uint8Array.prototype
    const { store, load } = Atomics
    let touched = 0
    const poison = (): never => {
      touched++
      throw new Error("mutable intrinsic reached")
    }
    const text = "q".repeat(70000)
    let pending
    try {
      globalThis.BigInt = new Proxy(originalBigInt, { apply: poison })
      Uint8Array.prototype.slice = poison
      Uint8Array.prototype.subarray = poison
      Uint8Array.prototype.set = poison
      Atomics.store = poison
      Atomics.load = poison
      pending = writeRuntimeDiagnostic(text, {
        table: lane.wasi.descriptors,
        fs: lane.fs,
        deadline,
      })
    } finally {
      globalThis.BigInt = originalBigInt
      Uint8Array.prototype.slice = slice
      Uint8Array.prototype.subarray = subarray
      Uint8Array.prototype.set = set
      Atomics.store = store
      Atomics.load = load
    }
    await pending
    expect(touched).toBe(0)
    expect(requests).toEqual([VfsOpcode.FCNTL_FD, VfsOpcode.WRITE])
    expect(peer.seekSync(original, 0n, "current")).toBe(BigInt(text.length + 1))
    const bytes = new Uint8Array(text.length + 1)
    expect(peer.readvSync(original, [bytes], 0n)).toBe(bytes.length)
    expect(new TextDecoder().decode(bytes)).toBe(text + "\n")
  },
  TEST_CAP_MS,
)
