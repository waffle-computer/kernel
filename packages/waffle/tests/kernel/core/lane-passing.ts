/** A lane's window survives a wait. The shared room and the Worker's stage belong to whoever runs next. */
import { Message, RING_BYTES } from "../../../kernel/abi/socket-wire.ts"
import { EAGAIN } from "../../../kernel/abi/wire.ts"
import { AREA } from "../../../kernel/core/area.ts"
import { Domain, SocketType } from "../../../kernel/tables/sockets.ts"
import {
  type Behind,
  BUFFER,
  busyEveryOtherTry,
  counted,
  isSame,
  Lanes,
  NET,
  OUT,
  SECRET,
  WASI,
} from "./behind-lanes.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, runCases } from "./findings.ts"
import { chooseCore } from "./version.ts"

const [FILES, FLAGS, COUNT] = [2048, 2064, 2068]
const WORD = Uint32Array.BYTES_PER_ELEMENT
const STEP = AREA.STAGE_BYTES
const LONG = RING_BYTES + 2 * STEP + 7
const Operation = { SEND: "push", RECEIVE: "peek" } as const
type Operation = (typeof Operation)[keyof typeof Operation]

function pair(f: Findings) {
  const lanes = new Lanes()
  const first = lanes.program()
  f.equal("socketpair", first.now(NET, "socketpair", Domain.UNIX, SocketType.STREAM, 0, OUT), 0)
  const [one, other] = [first.out, first.view.getUint32(OUT + WORD, true)]
  const second = lanes.child()
  return { lanes, first, second, one, other }
}

function contend(lanes: Lanes, operation: Operation | undefined): () => void {
  if (!operation) return () => {}
  const { disturb, waitEntries } = busyEveryOtherTry(lanes)
  let attempts = 0
  lanes.onCall = (name) => {
    if (name !== operation) return
    attempts++
    disturb()
  }
  return () => {
    if (attempts < 2) throw new Error(`${operation} never retried`)
    if (waitEntries() === 0) throw new Error(`${operation} never waited for the lock`)
  }
}

function send(from: Behind, fd: number, files: readonly number[], data: Uint8Array) {
  from.bytes.set(data, BUFFER)
  for (const [i, file] of files.entries()) from.view.setUint32(FILES + i * WORD, file, true)
  return from.call(NET, "sendmsg", fd, BUFFER, data.length, 0, 0, 0, FILES, files.length, OUT)
}

function receive(to: Behind, fd: number, length: number) {
  to.bytes.fill(SECRET, FILES, COUNT + WORD)
  return to.call(
    NET,
    "recvmsg",
    fd,
    BUFFER,
    length,
    Message.WAITALL,
    0,
    0,
    FILES,
    2,
    OUT,
    FLAGS,
    COUNT,
  )
}

function received(f: Findings, to: Behind, data: Uint8Array, count: number): void {
  f.equal("payload length", to.out, data.length)
  f.isTrue("payload changed", isSame(to.bytes.subarray(BUFFER, BUFFER + to.out), data))
  f.equal("flags", to.view.getUint32(FLAGS, true), 0)
  f.equal("descriptor count", to.view.getUint32(COUNT, true), count)
}

/** The pipe was made after the fork. Neither descriptor could have been inherited. */
async function pipeThrough(lanes: Lanes, f: Findings, to: Behind): Promise<void> {
  const [read, write] = [to.view.getUint32(FILES, true), to.view.getUint32(FILES + WORD, true)]
  const data = counted(37)
  f.equal("write through the second descriptor", await lanes.through(to.write(write, data)), 0)
  f.equal("written", to.out, data.length)
  f.equal("read through the first descriptor", await lanes.through(to.read(read, data.length)), 0)
  f.equal("read", to.out, data.length)
  f.isTrue("wrong pipe data", isSame(to.bytes.subarray(BUFFER, BUFFER + to.out), data))
  for (const fd of [read, write]) f.equal("close copy", to.now(WASI, "fd_close", fd), 0)
}

async function waiting(f: Findings, operation?: Operation): Promise<void> {
  const { lanes, first, second, one, other } = pair(f)
  const checked = contend(lanes, operation)
  for (const [from, to, a, b] of [
    [first, second, one, other],
    [second, first, other, one],
  ] as const) {
    const files = from.pipe()
    const data = counted(STEP)
    const answer = receive(to, b, data.length + 1)
    f.isTrue("the receiver did not wait", typeof answer !== "number")
    await lanes.settle()
    lanes.room.fill(SECRET)
    f.equal("send", await lanes.through(send(from, a, files, data)), 0)
    f.equal("sent", from.out, data.length)
    for (const fd of files) f.equal("close original", from.now(WASI, "fd_close", fd), 0)
    lanes.room.fill(SECRET)
    f.equal("receive", await lanes.through(answer), 0)
    received(f, to, data, files.length)
    await pipeThrough(lanes, f, to)
  }
  checked()
  f.equal("calls outside Rust", lanes.missed.join(), "")
  f.isWhole(lanes.h)
}

async function longSend(f: Findings, operation?: Operation): Promise<void> {
  const { lanes, first, second, one, other } = pair(f)
  const files = first.pipe()
  const before = counted(RING_BYTES)
  first.bytes.set(before, BUFFER)
  const fill = first.call(NET, "send", one, BUFFER, before.length, 0, OUT)
  f.equal("fill", await lanes.through(fill), 0)
  f.equal("full ring", first.out, before.length)
  const checked = contend(lanes, operation)
  const data = counted(LONG)
  const answer = send(first, one, files, data)
  f.isTrue("the sender did not wait", typeof answer !== "number")
  await lanes.settle()
  lanes.room.fill(SECRET)
  f.equal("drain the old bytes", await lanes.through(receive(second, other, before.length)), 0)
  received(f, second, before, 0)
  await lanes.settle()
  lanes.room.fill(SECRET)
  f.equal("receive the batch", await lanes.through(receive(second, other, LONG)), 0)
  received(f, second, data.subarray(0, STEP), files.length)
  await pipeThrough(lanes, f, second)
  lanes.room.fill(SECRET)
  const tail = data.subarray(STEP)
  f.equal("receive the tail", await lanes.through(receive(second, other, tail.length)), 0)
  received(f, second, tail, 0)
  f.equal("send", await lanes.through(answer), 0)
  f.equal("sent once", first.out, LONG)
  const extra = second.call(NET, "recv", other, BUFFER, 1, Message.DONTWAIT, OUT)
  f.equal("nothing repeated", await lanes.through(extra), EAGAIN)
  checked()
  f.equal("calls outside Rust", lanes.missed.join(), "")
  f.isWhole(lanes.h)
}

const cases: Cases = {
  "both lanes receive files after a wait": (f) => waiting(f),
  "a busy receive retries after the room changes": (f) => waiting(f, Operation.RECEIVE),
  "a busy send offers the original files again": (f) => waiting(f, Operation.SEND),
  "a long send waits before and after delivering its files": (f) => longSend(f),
  "a long send delivers files once through lock contention": (f) => longSend(f, Operation.SEND),
  "a long receive keeps its first control boundary through lock contention": (f) =>
    longSend(f, Operation.RECEIVE),
}
await chooseCore(process.env.LAB_CORE, coreFile)
await runCases(cases, () => false)
