import { createKernelEnv } from "./helpers/authority-kernel-env.js"
import { Errno } from "../vfs/errno.js"
import { expect, test, onTestFinished } from "bun:test"
import { writeRuntimeDiagnostic } from "../browser/worker/stderr.js"
import { DiagnosticDeadline } from "../core/control/diagnostic.js"
import { RIGHT_FD_ALLOCATE } from "../core/rights.js"
import { createSiblingVfsIdentity, VfsRuntimeClient } from "../vfs/runtime-bridge.js"
import { FcntlFdCmd, VfsOpcode, LaneState, WORD_STATE } from "../vfs/transport/lane-layout.js"
import { createTestVfsIdentity, connectTestVfsIdentity } from "./vfs-test-fs.js"
import { createKernelLane } from "./fixtures/kernel-lane.js"
import { openLane, relayLanePreview1 } from "./fixtures/relay-lane-ops.js"
import { withTtyLanes } from "./fixtures/tty-lanes.js"
import { TEST_CAP_MS } from "./fixtures/relay-lanes.js"

function files(shortThenLate?: Int32Array) {
  const connection = connectTestVfsIdentity(
    createTestVfsIdentity(),
    "tmpfs",
    undefined,
    undefined,
    shortThenLate,
  )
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

test.each(["format", "authorized", "redup"])(
  "an append diagnostic keeps the original OFD through %s",
  async (when) => {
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

function replaceTty(progress: number, replacement: string) {
  return withTtyLanes(async ({ a, openPty, aRequests }) => {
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
    await expect(pending).rejects.toThrow(String(7 - progress) + " of 7 diagnostic bytes unwritten")
    expect(calls).toBe(1)
    expect(new TextDecoder().decode(Uint8Array.from(accepted))).toBe("failed".slice(0, progress))
    expect(aRequests.filter((op) => op === VfsOpcode.FCNTL_FD)).toHaveLength(1)
    expect(aRequests).not.toContain(VfsOpcode.DESCRIBE_SLOT)
    expect(client.seekSync(file, 0n, "current")).toBe(0n)
  })
}
for (const progress of [0, 3]) {
  for (const replacement of ["same description", "different slave", "file"]) {
    test(
      "a PTY diagnostic stops after " + progress + " bytes on replacement by " + replacement,
      () => replaceTty(progress, replacement),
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

test(
  "a short append followed by a late error reports the exact spans without replay",
  async () => {
    const attempts = new Int32Array(new SharedArrayBuffer(4))
    const { lane, peer, original, requests } = files(attempts)
    const deadline = new DiagnosticDeadline(() => true)
    lane.fs.client.finishWithin(deadline)
    await expect(
      writeRuntimeDiagnostic("failure", { table: lane.wasi.descriptors, fs: lane.fs, deadline }),
    ).rejects.toThrow("3 confirmed, 5 unconfirmed, 0 never submitted")
    expect(Atomics.load(attempts, 0)).toBe(2)
    expect(requests.filter((op) => op === VfsOpcode.WRITE)).toHaveLength(2)
    expect(peer.seekSync(original, 0n, "current")).toBe(3n)
    const bytes = new Uint8Array(16)
    expect(peer.readvSync(original, [bytes], 0n)).toBe(8)
    expect(new TextDecoder().decode(bytes.subarray(0, 8))).toBe("failure\n")
  },
  TEST_CAP_MS,
)

test(
  "a borrowed lane cannot confirm the parent even with a matching slot incarnation",
  async () => {
    const env = await createKernelEnv()
    try {
      const contextKey = 120
      const lane = env.attachGuest({ contextKey, uid: 0, gid: 0, umask: 0o022 })
      const { client } = lane
      const fd = await client.open("/err", { access: "readwrite", create: true, minFd: 2 })
      await client.dup2(fd, 2)
      const inc = client.readSlot(2)!.slotIncarnation
      const check = (key: number) =>
        client.fcntlFd(2, FcntlFdCmd.DIAGNOSTIC_GETFD, BigInt(key), inc)
      expect(await check(contextKey)).toBe(0n)
      await expect(check(0)).rejects.toMatchObject({ errno: Errno.EBADF })
      const auth = await env.attachAuthority()
      const child = await auth.kernel.forkEnterChild(lane.laneId, 220, 220)
      expect(client.readSlot(2)?.slotIncarnation).toBe(inc)
      await expect(check(contextKey)).rejects.toMatchObject({ errno: Errno.EBADF })
      await auth.kernel.forkExitChild(lane.laneId, child, "exit")
      expect(await check(contextKey)).toBe(0n)
    } finally {
      await env.dispose()
    }
  },
  TEST_CAP_MS,
)

test(
  "a rejected diagnostic acquisition leaves a previous caller in flight",
  async () => {
    const env = await createKernelEnv()
    try {
      const { client } = env.attachGuest({ contextKey: 110, uid: 0, gid: 0, umask: 0o022 })
      const first = client.open("/existing", { access: "readwrite", create: true })
      client.finishWithin(new DiagnosticDeadline(() => true))
      const premature = () => client.fcntlFdSync(2, FcntlFdCmd.DIAGNOSTIC_GETFD, 110n, 1)
      expect(premature).toThrow("already has an active request")
      expect(premature).toThrow("already has an active request")
      expect(await first).toBe(0)
    } finally {
      await env.dispose()
    }
  },
  TEST_CAP_MS,
)
