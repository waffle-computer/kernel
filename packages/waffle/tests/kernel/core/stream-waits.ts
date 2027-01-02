/** A transfer that repeatedly fills or drains a ring while its caller stays suspended. */
import { SignalMode } from "../../../kernel/abi/wire.ts"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { Message, SocketOption } from "../../../kernel/abi/socket-wire.ts"
import { LEAVE } from "../../../kernel/abi/trap.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import { Answer, Shown, Step } from "../../../kernel/core/shared-numbers.ts"
import { BLOCK_BYTES, Errno, G, P, Signal, THREAD_OVER } from "../../../kernel/tables/layout.ts"
import { DupFlag } from "../../../kernel/abi/file-calls.ts"
import { OTHER, stopClock } from "../world.ts"
import { coreNamed } from "./builds.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, holdsTime, onWaits, runCases } from "./findings.ts"
import { BUFFER, OUT, Program } from "./program.ts"
import { secondThread } from "./relatives.ts"
import { inet } from "./socket-steps.ts"
import { Talker, two as twoTalkers } from "./talker.ts"
import {
  Kind,
  KINDS,
  Lost,
  MEMORY,
  MUCH,
  newEnds,
  Pair,
  stream,
  whileLowering,
} from "./two-ends.ts"
import { chooseCore } from "./version.ts"

const ROOM = BLOCK_BYTES
const TAIL = MUCH - 2 * ROOM
const RAN_AND_RESTARTS = 3
const LIMIT_MS = 1000

function prepare(writer: Program): void {
  writer.bytes.set(stream(0, MUCH), BUFFER)
  writer.list([BUFFER, MUCH])
}

function drain(pair: Pair): void {
  pair.reads("while waiting", ROOM, ROOM)
}

function promisedWriter({ h, there, two }: Pair): Program {
  const { world } = h
  const writer = new Program(h.with(there), MEMORY, undefined, true)
  h.with(world)
  writer.by = two.by
  prepare(writer)
  return writer
}

async function promisedWrite(f: Findings, kind: Kind): Promise<void> {
  const pair = new Pair(f, kind)
  const writer = promisedWriter(pair)
  const waits = onWaits(
    writer,
    () => {
      // Moving the list during the wait must not redirect a piece that was already started.
      writer.list([BUFFER, 1])
      drain(pair)
    },
    () => {
      f.equal("one promise remembers the second block", writer.place.seat.progress, ROOM)
      drain(pair)
    },
  )
  f.equal(kind, await writer.promised("fd_write", pair.to), 0)
  f.equal("all of the original piece", writer.moved, MUCH)
  f.equal("two waits", waits(), 2)
  f.equal("nothing carried to the next call", writer.place.seat.progress, 0)
  pair.reads("tail", TAIL)
  pair.isEmpty("through the promise")
}

function interruptedWrite(f: Findings, kind: Kind, blocks: 1 | 2): void {
  const pair = new Pair(f, kind)
  const { two, h, to } = pair
  const { pid, slot } = two.by!
  h.world.by.setSignal(two.by!, Signal.INT, SignalMode.HANDLE)
  let handled = 0
  two.place.seat.dispatch = () => {
    if (h.world.signals.claimSignal(slot) !== Signal.INT) return 0
    handled++
    return RAN_AND_RESTARTS
  }
  prepare(two)
  const signal = (): void => f.equal("the signal", h.world.signals.kill(pid, Signal.INT), 0)
  const waits = blocks === 1 ? onWaits(two, signal) : onWaits(two, () => drain(pair), signal)
  f.equal("partial write", two.write(to), 0)
  f.equal("even with SA_RESTART", handled, 1)
  f.equal("the completed prefix", two.moved, blocks * ROOM)
  f.equal("no wait after the signal", waits(), blocks)
  drain(pair)
  pair.isEmpty("interrupted")
}

async function yieldsWithRoom(f: Findings, kind: Kind): Promise<void> {
  const pair = new Pair(f, kind)
  const writer = promisedWriter(pair)
  // The reader keeps up. Only the end of the writer's turn can delay the tail.
  pair.there.calls.tick = () => {
    drain(pair)
    return BLOCK
  }
  const waits = onWaits(
    writer,
    () => {
      drain(pair)
      writer.budget.value = 1
    },
    {
      unheard: () => {
        f.equal("two blocks already read", pair.came, 2 * ROOM)
        f.equal("one block in this promise", writer.place.seat.progress, ROOM)
      },
    },
  )
  f.equal(kind, await writer.promised("fd_write", pair.to), 0)
  f.equal("one full ring and one yield", waits(), 2)
  f.equal("all bytes written", writer.moved, MUCH)
  pair.reads("after the yield", TAIL)
  pair.isEmpty("after the yield")
}

function losesWorker(f: Findings, kind: Kind): void {
  const pair = new Pair(f, kind)
  const { h, two, to } = pair
  const { kernel, words } = h.world
  const core = kernel.core as RustCore
  prepare(two)
  onWaits(two, () => drain(pair))
  const stop = (copy: number): void => {
    if (copy === 2) throw new Lost()
  }
  try {
    whileLowering(() => two.write(to), stop)
    throw new Error("the writer did not stop in its second copy")
  } catch (error) {
    if (!(error instanceof Lost)) throw error
  }
  f.equal("the loan and the ring", words[G.Blocks], 2)
  core.bury(OTHER)
  while (core.reapStep()) {}
  f.equal("only the ring after burial", words[G.Blocks], 1)
  pair.isEmpty("the unfinished copy never arrived")
}

const NEVER_WAITS = -1000
const CHANGES = [
  [LIMIT_MS, 0, Answer.LIMITED_ONCE],
  [0, LIMIT_MS, Answer.NOT_YET],
  [LIMIT_MS, NEVER_WAITS, Answer.LIMITED_ONCE],
  [NEVER_WAITS, 0, -Errno.AGAIN],
] as const

/** Stop exactly after the first byte, before the core has returned a wait to the bridge. */
function betweenParts(f: Findings, option: SocketOption): void {
  const [h, first, other] = twoTalkers(f)
  const { core } = h.world.calls
  const { peek, push, limit } = core.kernel
  if (typeof peek !== "function" || typeof push !== "function" || typeof limit !== "function")
    throw new Error("missing stream steps")
  const caller = core.caller(h.task.slot)
  const reading = option === SocketOption.RCVTIMEO
  for (const [before, after, expected] of CHANGES) {
    const [fd, peer] = first.pair()
    const fill = reading ? 1 : ROOM - 1
    f.equal("prepare stream", other.send(reading ? peer : fd, 1, fill), 0)
    f.equal("bytes in stream", other.told, fill)
    first.limit(fd, option, before)
    const step = (done: number, how: number): number =>
      reading
        ? peek(caller, fd, 2 - done, how | Step.ALL | Step.WHOLE, done)
        : push(caller, fd, core.stage.length - done, how)
    f.equal("first step", step(0, Step.MORE), Answer.DONE)
    f.equal("one byte moved", core.more, 1)
    other.limit(fd, option, after)
    const answer = step(1, Step.MORE | Step.LATER)
    f.equal(`changed from ${before} to ${after}`, answer, expected)
    if (answer === Answer.LIMITED_ONCE) f.equal("original milliseconds", limit(caller), before)
    core.releaseFiles(h.task.slot)
  }
  f.isWhole(h)
}

/** Make the same loans as a long send, leaving room for another thread between blocks. */
function blockSend({ f, h }: Talker, fd: number) {
  const { core } = h.world.calls
  const { take_block, finish_write, limit } = core.kernel
  if (
    typeof take_block !== "function" ||
    typeof finish_write !== "function" ||
    typeof limit !== "function"
  )
    throw new Error("missing block steps")
  const caller = core.caller(h.task.slot)
  const stage = new DataView(core.stage.buffer, core.stage.byteOffset)
  const word = (at: number): number => stage.getUint32(at * Uint32Array.BYTES_PER_ELEMENT, true)
  return {
    publish(left: number, how: number): void {
      const answer = take_block(caller, fd, left, how, 1)
      if (answer !== Answer.DONE || core.more !== ROOM)
        throw new Error(`expected a full block, got ${answer} with ${core.more} bytes`)
      const block = word(Shown.TAIL)
      core.lower(new Uint8Array(ROOM).fill(1), word(Shown.FIRST))
      f.equal("publish", finish_write(caller, fd, block, ROOM, Step.AGAIN), 1)
    },
    waits(left: number, what: string): void {
      const answer = take_block(caller, fd, left, Step.MORE | Step.LATER, 1)
      f.equal(what, answer, Answer.LIMITED_ONCE)
      f.equal("original milliseconds", limit(caller), LIMIT_MS)
      core.releaseFiles(h.task.slot)
    },
  }
}

const cases: Cases = {
  "WAITALL keeps its limit between the first byte and the wait"(f) {
    betweenParts(f, SocketOption.RCVTIMEO)
  },
  "a staged send keeps its limit between the first byte and the wait"(f) {
    betweenParts(f, SocketOption.SNDTIMEO)
  },
  "a TCP send keeps its limit between the first block and the wait"(f) {
    const [h, first, other] = twoTalkers(f)
    const address = inet(5000)
    const listener = other.listener(address)
    const fd = first.socket()
    f.equal("connect", first.connect(fd, address), 0)
    f.equal("accept", other.accept(listener), 0)
    const send = blockSend(first, fd)
    first.limit(fd, SocketOption.SNDTIMEO, LIMIT_MS)
    send.publish(MUCH, Step.MORE)
    other.limit(fd, SocketOption.SNDTIMEO, NEVER_WAITS)
    send.waits(MUCH - ROOM, "second step waits")
    f.isWhole(h)
  },
  "WAITALL keeps its limit through a third step"(f) {
    const [h, first, other] = twoTalkers(f)
    const [fd, peer] = first.pair()
    const { core } = h.world.calls
    const { peek, limit } = core.kernel
    if (typeof peek !== "function" || typeof limit !== "function")
      throw new Error("missing receive steps")
    const caller = core.caller(h.task.slot)
    const how = Step.MORE | Step.ALL | Step.WHOLE
    first.limit(fd, SocketOption.RCVTIMEO, LIMIT_MS)
    f.equal("send first byte", other.send(peer, 1, 1), 0)
    f.equal("first step", peek(caller, fd, 3, how, 0), Answer.DONE)
    f.equal("first byte moved", core.more, 1)
    other.limit(fd, SocketOption.RCVTIMEO, 0)
    f.equal("send second byte", other.send(peer, 2, 1), 0)
    f.equal("second step", peek(caller, fd, 2, how | Step.LATER, 1), Answer.DONE)
    f.equal("second byte moved", core.more, 1)
    f.equal("third step waits", peek(caller, fd, 1, how | Step.LATER, 2), Answer.LIMITED_ONCE)
    f.equal("original milliseconds", limit(caller), LIMIT_MS)
    core.releaseFiles(h.task.slot)
    f.isWhole(h)
  },
  "a send in blocks keeps its limit through a third step"(f) {
    const [h, first, other] = twoTalkers(f)
    const [fd, peer] = first.pair()
    const send = blockSend(first, fd)
    first.limit(fd, SocketOption.SNDTIMEO, LIMIT_MS)
    send.publish(4 * ROOM, Step.MORE)
    other.limit(fd, SocketOption.SNDTIMEO, 0)
    other.receives(peer, 1, ROOM)
    send.publish(3 * ROOM, Step.MORE | Step.LATER)
    send.waits(2 * ROOM, "third step waits")
    f.isWhole(h)
  },
  async "one promise holds the checked piece across two wakes"(f) {
    for (const kind of KINDS) await promisedWrite(f, kind)
  },
  "a handler in the first wait returns just the initial block"(f) {
    for (const kind of KINDS) interruptedWrite(f, kind, 1)
  },
  "a handler after a resumed block returns the whole prefix"(f) {
    for (const kind of KINDS) interruptedWrite(f, kind, 2)
  },
  async "a writer yields before the tail even when the ring has room"(f) {
    for (const kind of KINDS) await yieldsWithRoom(f, kind)
  },
  "a stopped writer continues with the right bytes and turn budget"(f) {
    const pair = new Pair(f, Kind.PIPE)
    const { h, two, to } = pair
    const { kernel } = h.world
    const { slot, pid } = two.by!
    prepare(two)
    const waits = onWaits(
      two,
      () => {
        h.world.signals.kill(pid, Signal.STOP)
        f.isTrue("the writer stopped", kernel.isStopped(slot))
        drain(pair)
        h.world.signals.kill(pid, Signal.CONT)
        two.budget.value = 1
      },
      () => {
        f.isTrue("the exhausted budget was refilled", two.budget.value > 1)
        drain(pair)
      },
    )
    f.equal("write after SIGCONT", two.write(to), 0)
    f.equal("two wakes", waits(), 2)
    f.equal("the count", two.moved, MUCH)
    pair.reads("after SIGCONT", TAIL)
    pair.isEmpty("after SIGCONT")
  },
  "an exit during the second wait never starts another copy"(f) {
    const pair = new Pair(f, Kind.PIPE)
    const { two, to, h } = pair
    prepare(two)
    onWaits(
      two,
      () => drain(pair),
      () => h.world.signals.kill(two.by!.pid, Signal.KILL),
    )
    try {
      two.write(to)
      throw new Error("the writer returned")
    } catch (error) {
      if (error !== LEAVE) throw error
    }
    f.equal("the signal that ends it", h.world.kernel.proc(two.by!.slot, P.Kill), Signal.KILL)
    f.equal("no count written on exit", two.moved, undefined)
    drain(pair)
    pair.isEmpty("after exit")
  },
  "closing the reader after a wake sends SIGPIPE and preserves the count"(f) {
    const pair = new Pair(f, Kind.PIPE)
    const { h, one, two, to, from } = pair
    h.world.by.setSignal(two.by!, Signal.PIPE, SignalMode.HANDLE)
    f.equal("only the other end reads", two.close(from), 0)
    prepare(two)
    onWaits(
      two,
      () => drain(pair),
      () => f.equal("last reader", one.close(from), 0),
    )
    f.equal("the write", two.write(to), 0)
    f.equal("before the close", two.moved, 2 * ROOM)
    f.equal("the signal", two.claimSignal(), Signal.PIPE)
    f.isWhole(h)
  },
  "a Worker lost on reentry keeps its unpublished loan until burial"(f) {
    for (const kind of KINDS) losesWorker(f, kind)
  },
  "a replaced descriptor and the last sibling leaving cannot retarget a retry"(f) {
    const pair = new Pair(f, Kind.PIPE)
    const { one, two, h, from, to } = pair
    const other = new Program(h)
    const [, replacement] = newEnds(one, Kind.PIPE)
    other.by = secondThread(h)
    prepare(one)
    const read = (): void => pair.reads("original pipe", ROOM, ROOM, two)
    onWaits(one, read, () => {
      f.equal("dup", other.dup(replacement, to, DupFlag.EXACT), to)
      f.equal("end", other.endThread(), 0)
      h.world.processes.end(other.by!.slot, THREAD_OVER)
      f.equal("no other thread remains", h.world.kernel.proc(h.task.slot, P.Threads), 0)
      read()
    })
    f.equal("write", one.write(to), 0)
    f.equal("full count", one.moved, MUCH)
    pair.reads("the original pipe's tail", TAIL, TAIL, two)
    f.equal("no held file", h.world.kernel.proc(h.task.slot, P.Uses), 0)
    f.equal("close", one.close(from), 0)
    f.isWhole(h)
  },
  "WAITALL consumes each resumed part once and stops at EOF"(f) {
    for (const close of [false, true]) {
      const pair = new Pair(f, Kind.SOCKET)
      const { one, two, from, to } = pair
      one.close(to)
      pair.sends(ROOM)
      onWaits(
        one,
        () => pair.sends(ROOM),
        () => {
          if (close) return void two.close(to)
          pair.sends(TAIL)
        },
      )
      f.equal("recv", one.net("recv", from, BUFFER, MUCH, Message.WAITALL, OUT), 0)
      f.equal("all that came", one.moved, pair.sent)
      pair.holds("WAITALL", one, pair.sent, [[BUFFER, pair.sent]])
      f.isWhole(pair.h)
    }
  },
  "a WAITALL timeout keeps the first absolute deadline across wakes"(f) {
    const pair = new Pair(f, Kind.SOCKET)
    const { one, from, h } = pair
    new Talker(f, h).limit(from, SocketOption.RCVTIMEO, LIMIT_MS)
    pair.sends(ROOM)
    holdsTime((clock) => {
      let first = 0
      const waits = onWaits(
        one,
        () => {
          first = h.task.deadline
          clock.at += LIMIT_MS / 2
          pair.sends(ROOM)
        },
        {
          unheard: () => {
            f.equal("same deadline", h.task.deadline, first)
            clock.at = first
          },
        },
      )
      f.equal("recv", one.net("recv", from, BUFFER, MUCH, Message.WAITALL, OUT), 0)
      f.equal("no extended timer", waits(), 2)
    })
    f.equal("prefix before the deadline", one.moved, 2 * ROOM)
    pair.holds("timeout", one, pair.sent, [[BUFFER, pair.sent]])
    pair.isEmpty("timeout")
  },
}

stopClock()
await chooseCore(coreNamed(process.env.LAB_CORE), coreFile)
await runCases(cases, () => false)
