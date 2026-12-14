import { afterEach, expect, test, setDefaultTimeout } from "bun:test"
import { createJobStopController } from "../browser/worker/job-stop.js"
import { Worker } from "node:worker_threads"
import { CopyWord, WriterState, parkLaneStopAck } from "../core/control/park-lane.js"
import { Roflags } from "../core/sock-flags.js"
import { allocateSharedControl } from "../memory/control.js"
import { encodeJobStop, wakeParkWord } from "../proc/signals.js"
import { ProcessErrno, Signal } from "../proc/types.js"
import {
  NET_LANE_BYTES,
  NET_LANE_HEADER_BYTES,
  NET_MSG_TRUNC,
  NET_RECV_STOP,
  NET_STATE_DONE,
  NET_STATE_IDLE,
  NET_STATE_PENDING,
  NET_WORD_REPLY_LEN,
  NET_WORD_REPLY_VAL1,
  NET_WORD_REPLY_VAL3,
  NET_WORD_SEQ,
  NET_WORD_STATE,
} from "../browser/net/socket-lane-layout.js"
import {
  LANE_TOTAL_BYTES,
  LaneState,
  WORD_CANCEL,
  WORD_FRAME_LEN,
  WORD_FRAME_SEQ,
  WORD_GUEST_FRAME_SEQ,
  WORD_OWNER_EPOCH,
  WORD_REPLY_INCARNATION,
  WORD_REQUEST_INCARNATION,
  WORD_RES_LO,
  WORD_STATE,
  createLaneView,
} from "../vfs/transport/lane-layout.js"
import type { CopyIoInput } from "./fixtures/copy-io-worker.js"
import { threadCopy, ATTEMPT } from "./fixtures/thread-copy.js"
import { eventually, TEST_CAP_MS } from "./fixtures/relay-lanes.js"

setDefaultTimeout(TEST_CAP_MS)
const cleanups: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close()
})

/** The test supplies kernel replies by hand. The real Worker owns the blocking call. */
function start(kind: CopyIoInput["kind"]) {
  const owner = threadCopy()
  const peer = owner.add()
  const lane = allocateSharedControl(kind === "recv" ? NET_LANE_BYTES : LANE_TOTAL_BYTES)
  const words = new Int32Array(lane)
  if (kind === "read") Atomics.store(words, WORD_OWNER_EPOCH, 1)
  const memory = new WebAssembly.Memory({ initial: 4, maximum: 4, shared: true })
  const checks = new Int32Array(allocateSharedControl(Int32Array.BYTES_PER_ELEMENT))
  const job = new Int32Array(allocateSharedControl(Int32Array.BYTES_PER_ELEMENT))
  const input: CopyIoInput = {
    job,
    kind,
    lane,
    memory,
    checks,
    parkLane: peer.parkLane,
    copyControl: peer.copyControl,
  }
  const result = Promise.withResolvers<number>()
  const launch = () => {
    const worker = new Worker(new URL("./fixtures/copy-io-worker.ts", import.meta.url), {
      workerData: input,
    })
    worker.on("message", (value: number | null) => {
      if (value === null) owner.threads.reconcileCopies()
      else result.resolve(value)
    })
    worker.once("error", result.reject)
    cleanups.push(async () => {
      owner.abort.abort()
      Atomics.store(job, 0, 0)
      wakeParkWord(peer.park)
      await worker.terminate()
    })
  }
  const output = new Uint8Array(memory.buffer, 0, 16)
  const quiet = () => Atomics.load(peer.control, CopyWord.WRITER) === WriterState.QUIET
  return { owner, peer, launch, lane, words, output, quiet, checks, job, result: result.promise }
}

async function blockedRead() {
  const state = start("read")
  const { peer, lane, quiet } = state
  const { ctrl, payload } = createLaneView(1, lane)
  state.launch()
  await eventually(
    () => Atomics.load(ctrl, WORD_STATE) === LaneState.REQUEST_READY && quiet(),
    true,
  )
  const inc = Atomics.load(ctrl, WORD_REQUEST_INCARNATION)
  Atomics.store(ctrl, WORD_REPLY_INCARNATION, inc)
  const publish = (status: number, data: number[]) => {
    payload.set(data)
    Atomics.store(ctrl, WORD_FRAME_LEN, data.length)
    Atomics.store(ctrl, WORD_STATE, status)
    wakeParkWord(peer.park)
  }
  const frame = (seq: number, data: number[]) => {
    Atomics.store(ctrl, WORD_FRAME_SEQ, seq)
    publish(LaneState.FRAME_TO_GUEST, data)
  }
  const ack = (seq: number) =>
    eventually(
      () =>
        Atomics.load(ctrl, WORD_STATE) === LaneState.IN_PROGRESS &&
        Atomics.load(ctrl, WORD_GUEST_FRAME_SEQ) === seq,
      true,
    )
  const done = (total: number, data: number[]) => {
    Atomics.store(ctrl, WORD_RES_LO, total)
    publish(LaneState.DONE, data)
  }
  return { ...state, ctrl, frame, ack, done, inc }
}

test("a continue between the last drain acknowledgement and guest resume clears the token", () => {
  const peer = threadCopy().add()
  const job = new Int32Array(allocateSharedControl(Int32Array.BYTES_PER_ELEMENT))
  const ack = parkLaneStopAck(peer.parkLane)
  const stop = createJobStopController(
    undefined,
    () => true,
    () => {},
  )
  stop.bind(job, ack, undefined, peer.park)
  const token = 17
  Atomics.store(job, 0, encodeJobStop(Signal.SIGSTOP, token))
  stop.acknowledgeDrain()
  expect(Atomics.load(ack, 0)).toBe(token)
  Atomics.store(job, 0, 0)
  stop.parkWhileStopped()
  expect(Atomics.load(ack, 0)).toBe(0)
})

test("a blocked VFS read needs no input to fence and only scatters its retained frame once", async () => {
  const { owner, output, ctrl, inc, frame, ack, done, result } = await blockedRead()
  await owner.copy(async () => {
    expect(Atomics.load(ctrl, WORD_CANCEL)).toBe(0)
    frame(1, [11, 12, 13])
    await ack(1)
    expect(output.every((byte) => byte === 0)).toBeTrue()
  })
  await eventually(() => output[8], 13)
  output[0] = 42
  done(5, [14, 15])
  expect(await result).toBe(5)
  expect(Array.from(output.slice(0, 2))).toEqual([42, 12])
  expect(Array.from(output.slice(8, 11))).toEqual([13, 14, 15])
  expect(Atomics.load(ctrl, WORD_REQUEST_INCARNATION)).toBe(inc)
  expect(Atomics.load(ctrl, WORD_CANCEL)).toBe(0)
})

test("a paused VFS reader acknowledges a stop without input and waits for continue after release", async () => {
  const { owner, peer, job, output, frame, ack, done, result } = await blockedRead()
  const stopAck = parkLaneStopAck(peer.parkLane)
  const token = 23
  await owner.copy(async () => {
    Atomics.store(job, 0, encodeJobStop(Signal.SIGSTOP, token))
    wakeParkWord(peer.park)
    await eventually(() => Atomics.load(stopAck, 0), token)
    frame(1, [31])
    await ack(1)
  })
  await eventually(() => Atomics.notify(peer.park, 0), 1)
  expect(output[0]).toBe(0)
  Atomics.store(job, 0, 0)
  wakeParkWord(peer.park)
  await eventually(() => output[0], 31)
  done(1, [])
  expect(await result).toBe(1)
})

test("a full retention slot refuses before the next frame ACK, preserving the completed prefix", async () => {
  const { owner, peer, output, ctrl, frame, ack, done, result, quiet } = await blockedRead()
  frame(1, [1, 2, 3])
  await ack(1)
  await eventually(() => output[8], 3)
  await eventually(quiet, true)
  const copying = owner.copy(async (signal) => {
    frame(2, [4])
    await ack(2)
    frame(3, [5])
    await eventually(() => signal.aborted, true)
    expect(peer.request()).toBe(-ATTEMPT)
    expect(Atomics.load(ctrl, WORD_GUEST_FRAME_SEQ)).toBe(2)
    expect(Atomics.load(ctrl, WORD_STATE)).toBe(LaneState.FRAME_TO_GUEST)
    expect(Array.from(output.slice(8, 11))).toEqual([3, 0, 0])
  })
  await expect(copying).rejects.toMatchObject({ errno: ProcessErrno.AGAIN })
  await ack(3)
  done(5, [])
  expect(await result).toBe(5)
  expect(Array.from(output.slice(8, 11))).toEqual([3, 4, 5])
})

test("socket receive returns the lane to IDLE while data, count and flags remain private", async () => {
  const { owner, peer, launch, words, lane, output, quiet, result } = start("recv")
  launch()
  await eventually(() => Atomics.load(words, NET_WORD_STATE) === NET_STATE_PENDING && quiet(), true)
  const seq = Atomics.load(words, NET_WORD_SEQ)
  await owner.copy(async () => {
    new Uint8Array(lane, NET_LANE_HEADER_BYTES, 4).set([1, 2, 3, 4])
    Atomics.store(words, NET_WORD_REPLY_LEN, 4)
    Atomics.store(words, NET_WORD_REPLY_VAL1, NET_RECV_STOP)
    Atomics.store(words, NET_WORD_REPLY_VAL3, NET_MSG_TRUNC)
    Atomics.store(words, NET_WORD_STATE, NET_STATE_DONE)
    wakeParkWord(peer.park)
    await eventually(() => Atomics.load(words, NET_WORD_STATE), NET_STATE_IDLE)
    expect(output.every((byte) => byte === 0)).toBeTrue()
  })
  expect(await result).toBe(0)
  expect(Array.from(output.slice(0, 4))).toEqual([1, 2, 3, 4])
  const view = new DataView(output.buffer)
  expect(view.getUint32(8, true)).toBe(4)
  expect(view.getUint16(12, true)).toBe(Roflags.RECV_DATA_TRUNCATED)
  expect(Atomics.load(words, NET_WORD_SEQ)).toBe(seq)
})

test("an expired native wait returns TIMED_OUT once after the fence", async () => {
  const { owner, launch, output, checks, result } = start("timeout")
  const attempt = owner.copy(async () => {
    await eventually(() => Atomics.load(checks, 0) > 0, true)
    expect(output[0]).toBe(0)
  })
  launch()
  await attempt
  expect(await result).toBe(2)
  expect(output[0]).toBe(2)
})
