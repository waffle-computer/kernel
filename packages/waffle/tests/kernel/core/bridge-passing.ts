/** Open files that come with bytes, where the bridge moves the bytes some other way than one step over the stage. */
import { Message, RING_BYTES } from "../../../kernel/abi/socket-wire.ts"
import { AREA } from "../../../kernel/core/area.ts"
import { EAGAIN, Open } from "../../../kernel/abi/wire.ts"
import { F, Signal } from "../../../kernel/tables/layout.ts"
import { Disposition } from "../../../kernel/tables/process.ts"
import { Domain, SocketType } from "../../../kernel/tables/sockets.ts"
import { BUFFER as WINDOW, Lanes, NET, OUT as LANE_OUT, RAN, SECRET, WASI } from "./behind-lanes.ts"
import { coreNamed } from "./builds.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, onWaits, runCases } from "./findings.ts"
import { BUFFER, OUT, type Program } from "./program.ts"
import { closesAtExec } from "./programs.ts"
import { Kind, MUCH, Pair, stream } from "./two-ends.ts"
import { chooseCore } from "./version.ts"

/** Where a program has the numbers of files, and what the call says about them. */
const [FILES, FLAGS, COUNT] = [2048, 3072, 3076]
const WORD = Uint32Array.BYTES_PER_ELEMENT
const STEP = AREA.STAGE_BYTES
const [BEFORE, WITH_FILES, AFTER] = [30, 100, 50]
/** More than a block is still wanted after the first ring, so the rest of the call goes on in one promise. */
const WHOLE = 2 * RING_BYTES + BEFORE + WITH_FILES

interface Got {
  readonly files: readonly number[]
  readonly flags: number
}

class Passing extends Pair {
  constructor(f: Findings) {
    super(f, Kind.SOCKET)
    f.equal("only the child writes", this.one.close(this.to), 0)
  }
  /** Files that only the child has, and who they are for the kernel. */
  files(): readonly [number, number] {
    this.f.equal("pipe", this.two.pipe(), 0)
    return [this.two.view.getInt32(OUT, true), this.two.view.getInt32(OUT + WORD, true)]
  }
  /** The child sends the next bytes of the stream with these files. */
  sendsFiles(files: readonly number[], bytes: number): void {
    const { two, f, to } = this
    two.bytes.set(stream(this.sent, bytes), BUFFER)
    new Uint32Array(two.bytes.buffer, FILES, files.length).set(files)
    const errno = two.net("sendmsg", to, BUFFER, bytes, 0, 0, 0, FILES, files.length, OUT)
    f.equal("sendmsg", errno, 0)
    f.equal("sendmsg, the count", two.moved, bytes)
    this.sent += bytes
  }
  /** In the middle of others, and all of it is there when the reader wakes. */
  sendsBetween(files: readonly number[]): void {
    this.sends(BEFORE)
    this.sendsFiles(files, WITH_FILES)
    this.sends(AFTER)
  }
  /** `bytes` is what has to come of the `most` that it asks for. */
  receives(bytes: number, most: number, room: number, flags = 0): Got {
    const { one, f, from } = this
    one.bytes.fill(0xff, FILES, COUNT + WORD)
    const into = [FILES, room, OUT, FLAGS, COUNT] as const
    f.equal("recvmsg", one.net("recvmsg", from, BUFFER, most, flags, 0, 0, ...into), 0)
    f.equal("recvmsg, the count", one.moved, bytes)
    this.holds("recvmsg", one, one.moved ?? 0, [[BUFFER, bytes]])
    const count = one.view.getUint32(COUNT, true)
    const files = Array.from({ length: count }, (_, index) =>
      one.view.getUint32(FILES + index * WORD, true),
    )
    return { files, flags: one.view.getUint32(FLAGS, true) }
  }
  /** What the reader got is what the child has sent, in the same order. */
  areSame(got: readonly number[], sent: readonly number[]): void {
    const { h, two, f } = this
    const { kernel } = h.world
    const rows = (slot: number, fds: readonly number[]) => fds.map((fd) => kernel.file(slot, fd))
    f.equal("files", rows(h.task.slot, got).join(), rows(two.by!.slot, sent).join())
  }
  /** Only the child and `more` others have these files. */
  areHeld(files: readonly number[], more: number): void {
    const { h, two, f } = this
    const { kernel } = h.world
    for (const fd of files)
      f.equal("references", kernel.fileWord(kernel.file(two.by!.slot, fd), F.Refs), 1 + more)
  }
}

/** Two rings go by, and the second one inside the promise. Then the files are there. */
function waitsFor(pair: Passing, files: readonly number[]): () => number {
  pair.sends(RING_BYTES)
  return onWaits(
    pair.one,
    () => pair.sends(RING_BYTES),
    () => pair.sendsBetween(files),
  )
}

/** A write of more than a ring. Whoever reads makes room each time when it waits. */
function sendsLong(pair: Passing, files: readonly number[], drain: () => void): void {
  let waits = 0
  pair.two.onPark = () => {
    waits++
    drain()
  }
  pair.sendsFiles(files, MUCH)
  pair.f.isTrue("the long send never waited", waits > 1)
}

const asksForMore = (program: Program, from: number): number | undefined =>
  program.net("recv", from, BUFFER, 1, Message.DONTWAIT, OUT)

const cases: Cases = {
  "a receive that goes on in a promise takes the files on its own stack"(f) {
    const pair = new Passing(f)
    const files = pair.files()
    const waits = waitsFor(pair, files)
    const flags = Message.WAITALL | Message.CLOEXEC
    const got = pair.receives(WHOLE, MUCH, files.length, flags)
    f.equal("waits", waits(), 2)
    f.equal("flags", got.flags, 0)
    pair.areSame(got.files, files)
    for (const fd of got.files) f.equal("close on exec", closesAtExec(pair.h, fd), 1)
    pair.areHeld(files, 1)
    pair.reads("behind the message", AFTER)
    pair.isEmpty("behind the message")
  },
  "a receive in a promise says when it had room for one of two files"(f) {
    const pair = new Passing(f)
    const files = pair.files()
    const waits = waitsFor(pair, files)
    const got = pair.receives(WHOLE, MUCH, 1, Message.WAITALL)
    f.equal("waits", waits(), 2)
    f.equal("flags", got.flags, Message.CTRUNC)
    pair.areSame(got.files, files.slice(0, 1))
    pair.areHeld(files.slice(1), 0)
    pair.reads("behind the message", AFTER)
    pair.isEmpty("behind the message")
  },
  "a receive without room for files ends behind their bytes all the same"(f) {
    const pair = new Passing(f)
    const files = pair.files()
    const waits = waitsFor(pair, files)
    const { one, from } = pair
    f.equal("recv", one.net("recv", from, BUFFER, MUCH, Message.WAITALL, OUT), 0)
    f.equal("recv, the count", one.moved, WHOLE)
    pair.holds("recv", one, WHOLE, [[BUFFER, WHOLE]])
    f.equal("waits", waits(), 2)
    pair.areHeld(files, 0)
    pair.reads("behind the message", AFTER)
    pair.isEmpty("behind the message")
  },
  "a handler ends a receive in a promise, and the next one gets the files"(f) {
    const pair = new Passing(f)
    const files = pair.files()
    const { one, h } = pair
    const { kernel } = h.world
    pair.sends(RING_BYTES)
    one.place.seat.dispatch = () => (kernel.claimSignal(h.task.slot) === Signal.INT ? RAN : 0)
    kernel.dispose(h.task.slot, Signal.INT, Disposition.Handle, false)
    onWaits(
      one,
      () => pair.sends(RING_BYTES),
      () => void kernel.kill(h.task.pid, Signal.INT),
    )
    const first = pair.receives(2 * RING_BYTES, MUCH, files.length, Message.WAITALL)
    f.equal("no files yet", first.files.length, 0)
    pair.sendsBetween(files)
    const got = pair.receives(BEFORE + WITH_FILES, MUCH, files.length, Message.WAITALL)
    pair.areSame(got.files, files)
    pair.reads("behind the message", AFTER)
    pair.isEmpty("behind the message")
  },
  "a long send gives its files away once, with its first bytes"(f) {
    const pair = new Passing(f)
    const files = pair.files()
    let came: Got | undefined
    sendsLong(pair, files, () => {
      // The files came with one step, and the message ends there for whoever reads.
      if (!came) came = pair.receives(STEP, MUCH, files.length)
      else pair.reads("the rest", RING_BYTES - STEP, RING_BYTES - STEP)
    })
    pair.areSame(came!.files, files)
    pair.areHeld(files, 1)
    const left = pair.sent - pair.came
    f.equal("no more files", pair.receives(left, left, 2, Message.WAITALL).files.length, 0)
    pair.isEmpty("the long send")
  },
  "a plain read ends behind the bytes of a message when they fill the stage"(f) {
    const pair = new Passing(f)
    const files = pair.files()
    pair.sendsFiles(files, STEP)
    pair.sends(AFTER)
    pair.reads("the message", STEP)
    pair.areHeld(files, 0)
    pair.reads("behind the message", AFTER)
    pair.isEmpty("behind the message")
  },
  "a long read goes over the stage up to the end of the first message"(f) {
    const pair = new Passing(f)
    const files = pair.files()
    pair.sends(2 * STEP + 1)
    pair.sendsFiles(files, WITH_FILES)
    pair.sends(AFTER)
    const got = pair.receives(2 * STEP + 1 + WITH_FILES, MUCH, 2, Message.WAITALL)
    pair.areSame(got.files, files)
    pair.reads("behind the message", AFTER)
    pair.isEmpty("behind the message")
  },
  "bytes without files still go through blocks and in one promise"(f) {
    const pair = new Passing(f)
    const { one, two, from, to } = pair
    pair.sends(RING_BYTES)
    const waits = onWaits(
      one,
      () => pair.sends(RING_BYTES),
      () => pair.sends(MUCH - 2 * RING_BYTES),
    )
    f.equal("no files", pair.receives(MUCH, MUCH, 2, Message.WAITALL).files.length, 0)
    f.equal("waits", waits(), 2)
    f.equal("nothing more", asksForMore(one, from), EAGAIN)
    f.equal("close", two.close(to), 0)
    f.isWhole(pair.h)
  },
  "the numbers of files are with the program before the call can wait again"(f) {
    const lanes = new Lanes()
    const lane = lanes.program()
    const path = "/open/unlinked"
    const kept = lanes.h.open("/open/a")
    const last = lanes.h.open(path, { flags: Open.CREAT, write: true })
    const made = lane.now(NET, "socketpair", Domain.UNIX, SocketType.STREAM, 0, LANE_OUT)
    f.equal("socketpair", made, 0)
    const [to, from] = [lane.out, lane.view.getUint32(LANE_OUT + WORD, true)]
    for (const [index, fd] of [kept, last].entries())
      lane.view.setUint32(FILES + index * WORD, fd, true)
    const sent = lane.now(NET, "sendmsg", to, WINDOW, 1, 0, 0, 0, FILES, 2, LANE_OUT)
    f.equal("sendmsg", sent, 0)
    lanes.h.unlink(path)
    f.equal("close", lane.now(WASI, "fd_close", last), 0)
    lane.bytes.fill(SECRET, FILES, COUNT + WORD)
    // They go from the stage into the window, and never into the room.
    const seen: number[] = []
    lanes.onCall = (name) => {
      if (name === "reap") seen.push(lane.view.getUint32(FILES, true))
    }
    const into = [FILES, 1, LANE_OUT, FLAGS, COUNT] as const
    f.equal("recvmsg", lane.now(NET, "recvmsg", from, WINDOW, 1, 0, 0, 0, ...into), 0)
    lanes.onCall = () => {}
    f.isTrue("nobody freed the unlinked file", seen.length > 0)
    const got = lane.view.getUint32(FILES, true)
    f.equal("the number before the first wait", seen[0], got)
    const { world, task } = lanes.h
    f.isTrue("a number that the program has", world.kernel.file(task.slot, got) >= 0)
    f.equal("one had room", lane.view.getUint32(COUNT, true), 1)
    f.equal("the other had none", lane.view.getUint32(FLAGS, true), Message.CTRUNC)
    f.isWhole(lanes.h)
  },
}

await chooseCore(coreNamed(process.env.LAB_CORE), coreFile)
await runCases(cases, () => false)
