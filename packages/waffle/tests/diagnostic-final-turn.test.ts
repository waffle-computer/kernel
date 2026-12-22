import { expect, test } from "bun:test"
import { bootstrap, type RuntimeWorkerMessage } from "../browser/worker.js"
import { TerminalOutputBudget } from "../browser/terminal-output.js"
import { RIGHT_FD_WRITE } from "../core/rights.js"
import { createWorkerProcessTransport } from "../proc/worker-client.js"
import {
  createSiblingVfsIdentity,
  VfsRuntimeClient,
  wakeVfsLaneLost,
} from "../vfs/runtime-bridge.js"
import {
  CallHold,
  GUEST_FRAME_SEQ_START,
  LANE_PAYLOAD_BYTES,
  LaneState,
  VfsOpcode,
  WORD_CALL_HOLD,
  WORD_GUEST_FRAME_SEQ,
  WORD_STATE,
  WORD_WAIT_SEQ,
} from "../vfs/transport/lane-layout.js"
import { preview1CommandModule } from "./fixtures/preview1-command.js"
import { standaloneRuntimeProcess } from "./fixtures/standalone-runtime-process.js"
import {
  createTestVfsConnection,
  connectTestVfsIdentity,
  holdTestVfsWorker,
  settleTestExecLane,
} from "./vfs-test-fs.js"
import { testCap, CHILD_LIMIT_MS } from "./subprocess-caps.js"

function inheritedOutput() {
  const transport = createWorkerProcessTransport()
  transport.resources.push({ kind: "web-terminal", target: 1 })
  transport.bindings.push({ fd: 2, reference: 0, rightsBase: RIGHT_FD_WRITE, rightsInheriting: 0n })
  return standaloneRuntimeProcess(transport)
}

function completion(message: RuntimeWorkerMessage) {
  return message.type === "error" || message.type === "exit" || message.type === "cleanup-error"
}

async function mixedStdio(named: boolean, replace: boolean) {
  const conn = createTestVfsConnection()
  const budget = new TerminalOutputBudget(4096)
  const reader = budget.open(4096)
  reader.grant(4096)
  const messages: RuntimeWorkerMessage[] = []
  const output: string[] = []
  let custom = 0
  let denied = false
  let reenter: () => void
  const customWrite = () => {
    custom++
    return 1
  }
  const stdout = {
    kind: "terminal" as const,
    write: customWrite,
    tryWrite: customWrite,
    read: () => 0,
    readiness: () => ({ readable: false, writable: true, hangup: false }),
  }
  const fail = {
    toString() {
      try {
        reenter()
      } catch {
        denied = true
      }
      if (replace && !changed) {
        changed = true
        change()
      }
      return "mixed"
    },
  }
  let change: () => void
  let changed = false
  const request = {
    controlGrant: { kind: "unbounded" as const },
    module: preview1CommandModule,
    args: ["test"],
    env: {},
    filesystem: conn.client,
    ...(named ? { runtimeProcess: inheritedOutput() } : { terminalOutput: reader.connection }),
  }
  try {
    await bootstrap(
      request,
      {
        stdio: { 1: stdout },
        run({ fs, post }) {
          reenter = () => post("stdout", Uint8Array.of(33))
          change = () => fs.client.dup2Sync(1, 2)
          throw fail
        },
      },
      {
        crossOriginIsolated: true,
        postMessage(message) {
          messages.push(message)
          if (message.type === "stdout" || message.type === "stderr")
            output.push(message.type + " " + new TextDecoder().decode(message.data))
        },
      },
    )
    budget.service((target, data) => {
      output.push("ring " + target + " " + new TextDecoder().decode(data))
      return data.length
    })
    expect(denied).toBe(true)
    expect(custom).toBe(0)
    const reports = messages.filter(completion)
    expect(reports).toMatchObject([{ type: "error", code: 1 }])
    if (replace) {
      expect(changed).toBe(true)
      expect(output).toEqual([])
      expect(reports[0]).toMatchObject({ cleanupErrors: [expect.stringContaining("unwritten")] })
      return
    }
    expect(output).toEqual([named ? "stdout mixed\n" : "ring 2 mixed\n"])
    expect(reports[0]).not.toHaveProperty("cleanupErrors")
  } finally {
    reader.close()
    conn.dispose()
  }
}

for (const named of [false, true]) {
  const label = named
    ? "imported stdout on fd 2 without a ring"
    : "default stderr with a ring and custom stdout"
  test(label, () => mixedStdio(named, false), testCap())
  test(label + " refuses replacement", () => mixedStdio(named, true), testCap())
}

function waitForContinuation(ctrl: Int32Array) {
  const until = performance.now() + CHILD_LIMIT_MS
  for (;;) {
    const seq = Atomics.load(ctrl, WORD_WAIT_SEQ)
    const state = Atomics.load(ctrl, WORD_STATE)
    if (state === LaneState.FRAME_TO_GUEST) return
    if (state === LaneState.DONE || performance.now() >= until) throw new Error("no continuation")
    Atomics.wait(ctrl, WORD_WAIT_SEQ, seq, until - performance.now())
  }
}

test(
  "epoch loss after the final continuation admission leaves the borrow to real detach",
  async () => {
    const conn = createTestVfsConnection()
    const sibling = connectTestVfsIdentity(createSiblingVfsIdentity(conn.client))
    const peer = new VfsRuntimeClient(sibling.client)
    const ctrl = new Int32Array(conn.client.sab)
    const reports: RuntimeWorkerMessage[] = []
    const requests: number[] = []
    let resume: (() => void) | undefined
    let detached = false
    let original = -1
    let active = false
    let frameChecks = 0
    let loss = false
    // isRevoked reads revocations after it samples the epoch and state. Drop the lane
    // at this exact boundary on sendNextWriteFrame's remaining-budget check.
    const filesystem = {
      ...conn.client,
      get revocations() {
        if (!loss && frameChecks === 2) {
          loss = true
          wakeVfsLaneLost(conn.client)
        }
        return conn.client.revocations
      },
    }
    const run = () =>
      bootstrap(
        {
          controlGrant: { kind: "unbounded" },
          module: preview1CommandModule,
          args: ["test"],
          env: {},
          filesystem,
        },
        {
          run({ fs }) {
            original = fs.client.openSync("log", { access: "readwrite", create: true })
            fs.client.dup2Sync(original, 2)
            active = true
            throw "q".repeat(LANE_PAYLOAD_BYTES)
          },
        },
        {
          crossOriginIsolated: true,
          postMessage(message) {
            if (completion(message)) reports.push(message)
          },
        },
        {
          onFilesystemRequest(op) {
            if (!active) return
            requests.push(op)
            if (op !== VfsOpcode.WRITE) return
            waitForContinuation(ctrl)
            resume = holdTestVfsWorker()
          },
          diagnosticClock() {
            if (resume && Atomics.load(ctrl, WORD_STATE) === LaneState.FRAME_TO_GUEST) frameChecks++
            return 0
          },
        },
      )
    try {
      await run()
      expect(Atomics.load(ctrl, WORD_CALL_HOLD)).toBe(CallHold.BORROWED)
      resume?.()
      resume = undefined
      // A sibling replaces fd 2 before detach. The kernel promotes the still-held
      // operand and the exiting Worker must not clear it or touch the new file.
      const replacement = peer.client.openSync("replacement", { access: "readwrite", create: true })
      peer.client.dup2Sync(replacement, 2)
      const promoted = Atomics.load(ctrl, WORD_CALL_HOLD)
      await settleTestExecLane(conn.client, "revoke-exec-lane")
      detached = true
      expect(promoted).toBe(CallHold.RETAINED)
      expect(loss).toBe(true)
      expect(frameChecks).toBe(2)
      expect(requests).toEqual([VfsOpcode.FCNTL_FD, VfsOpcode.WRITE])
      expect(Atomics.load(ctrl, WORD_GUEST_FRAME_SEQ)).toBe(GUEST_FRAME_SEQ_START)
      expect(reports).toMatchObject([
        {
          type: "cleanup-error",
          code: 1,
          cleanupErrors: [
            expect.stringContaining(
              "0 confirmed, " + (LANE_PAYLOAD_BYTES + 1) + " unconfirmed, 0 never submitted",
            ),
          ],
        },
      ])
      expect(peer.client.seekSync(2, 0n, "end")).toBe(0n)
      expect(peer.client.seekSync(original, 0n, "end")).toBe(0n)
    } finally {
      resume?.()
      if (!detached) await settleTestExecLane(conn.client, "revoke-exec-lane")
      peer.dispose()
      sibling.dispose()
      conn.dispose()
    }
  },
  testCap(2),
)

test(
  "a confirmed multi-frame diagnostic releases the borrow before close",
  async () => {
    const conn = createTestVfsConnection()
    const ctrl = new Int32Array(conn.client.sab)
    const requests: number[] = []
    const reports: RuntimeWorkerMessage[] = []
    let released = false
    const run = () =>
      bootstrap(
        {
          controlGrant: { kind: "unbounded" },
          module: preview1CommandModule,
          args: ["test"],
          env: {},
          filesystem: conn.client,
        },
        {
          run({ fs }) {
            const original = fs.client.openSync("log", { access: "readwrite", create: true })
            fs.client.dup2Sync(original, 2)
            requests.length = 0
            throw "q".repeat(LANE_PAYLOAD_BYTES)
          },
          beforeFinish() {
            released =
              Atomics.load(ctrl, WORD_CALL_HOLD) === CallHold.NONE &&
              Atomics.load(ctrl, WORD_STATE) === LaneState.IDLE
          },
        },
        {
          crossOriginIsolated: true,
          postMessage(m) {
            if (completion(m)) reports.push(m)
          },
        },
        {
          onFilesystemRequest(op) {
            requests.push(op)
          },
        },
      )
    try {
      await run()
      expect(released).toBe(true)
      expect(requests.slice(0, 2)).toEqual([VfsOpcode.FCNTL_FD, VfsOpcode.WRITE])
      expect(requests).toContain(VfsOpcode.CLOSE_MANY)
      expect(reports).toMatchObject([{ type: "error", code: 1 }])
      expect(reports[0]).not.toHaveProperty("cleanupErrors")
    } finally {
      conn.dispose()
    }
  },
  testCap(),
)
