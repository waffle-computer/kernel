import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { EAGAIN, ENOSYS } from "../core/control/errno.js"
import { Resource, type ResourceLimit } from "../core/control/resource-limits.js"
import {
  COPY_CONTROL_BYTES,
  CopyWord,
  NO_COPY,
  PARK_LANE_BYTES,
  PermitState,
  ProducerState,
  WriterState,
} from "../core/control/park-lane.js"
import { RIGHT_FD_WRITE } from "../core/rights.js"
import { PipeDirection, SlotKind } from "../core/slot-kind.js"
import { SharedPipe } from "../proc/pipe/shared-pipe.js"
import { PipeController } from "../proc/pipes.js"
import { committedReservations, type CommittedResource } from "../proc/owner/attachment.js"
import { ResourceKind } from "../proc/owner/resource-kind.js"
import { MAIN_THREAD_ID, claimArbiterExecing } from "../proc/directory/arbiter.js"
import { allocateSharedControl } from "../memory/control.js"
import { allocateOwnerRequestArea, OwnerRequestLane } from "../proc/owner/lane.js"
import { decodeLimitReply, encodeOwnerPrlimit } from "../proc/owner/limits/codec.js"
import { OwnerControlType, OwnerPageType } from "../proc/owner/message-types.js"
import { encodeSnapshotReserve } from "../proc/owner/continuation/sources.js"
import {
  encodeOwnerRequest,
  OwnerRequestKind,
  writeOwnerForkReserveFixed,
} from "../proc/owner/request-codec.js"
import { encodeOwnerThreadSpawn } from "../proc/owner/thread-codec.js"
import {
  requestSignal,
  setSignalDisposition,
  SignalDisposition,
  signalPending,
} from "../proc/signals.js"
import { Signal } from "../proc/types.js"
import {
  continuationBody,
  continuationOwner,
  finish,
  permit,
  result,
} from "./fixtures/continuation-owner.js"
import { eventually, TEST_CAP_MS, tryReadStream } from "./fixtures/relay-lanes.js"

setDefaultTimeout(TEST_CAP_MS)
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!()
})

function reserve(lane: OwnerRequestLane) {
  return lane.publish(encodeSnapshotReserve(continuationBody))
}

test("a threaded image that describes its own table is refused, and its attachment once", async () => {
  const { main, pages, tickets, leader } = await continuationOwner(cleanup, { threaded: true })
  const before = Array.from(new Int32Array(leader.identity))
  const body = { ...continuationBody, launchData: true }
  const request = encodeOwnerRequest(body, OwnerRequestKind.CONTINUATION_RESERVE)
  const id = main.lane.publish(request, () => {})
  expect(await result(main.lane, id)).toBe(-ENOSYS)
  expect(pages.filter((message) => message.type === OwnerPageType.REFUSED)).toEqual([
    { type: OwnerPageType.REFUSED, key: main.registration.key, id },
  ])
  expect(tickets).toEqual([])
  expect(Array.from(new Int32Array(leader.identity))).toEqual(before)
})

test("a private image's kernel snapshot is staged before the parent captures its memory", async () => {
  const { main, tickets, env } = await continuationOwner(cleanup)
  const id = reserve(main.lane)
  expect(await result(main.lane, id)).toBe(0)
  const { reservation, transport } = tickets[0]!
  expect(reservation.threaded).toBeUndefined()
  expect(transport).toBeDefined()
  expect(env.processTable.getProcess(reservation.contextKey)).toBeDefined()
})

const startArg = 0x6754
const secondaryKey = 9
async function threadedOwner() {
  const owner = await continuationOwner(cleanup, { threaded: true })
  const { main, pages, service } = owner
  const spawning = main.lane.publish(encodeOwnerThreadSpawn(startArg, true))
  await eventually(() => pages.some((m) => m.type === OwnerPageType.THREAD_LAUNCH), true)
  const request = pages.find((m) => m.type === OwnerPageType.THREAD_LAUNCH)!
  const area = allocateOwnerRequestArea()
  const copyControl = allocateSharedControl(COPY_CONTROL_BYTES)
  service.handle({
    type: OwnerControlType.ADMIT_THREAD,
    key: secondaryKey,
    mainImage: main.registration.key,
    ticket: request.payload.ticket,
    parkLane: allocateSharedControl(PARK_LANE_BYTES),
    copyControl,
    ...area,
  })
  service.handle({ type: OwnerControlType.THREAD_READY, key: secondaryKey })
  expect(await result(main.lane, spawning)).toBe(request.payload.tid)
  const leader = new Int32Array(main.registration.copyControl!)
  const peer = new Int32Array(copyControl)
  Atomics.store(leader, CopyWord.WRITER, WriterState.QUIET)
  Atomics.store(peer, CopyWord.WRITER, WriterState.QUIET)
  return {
    ...owner,
    leaderControl: leader,
    peer,
    lane: new OwnerRequestLane(area, owner.doorbell),
    tid: request.payload.tid,
  }
}

test("only the granted caller can finish, with its entry and a cut after reserve", async () => {
  const f = await threadedOwner()
  const { main, lane, peer, leaderControl, tid } = f
  const { signals } = main.row
  setSignalDisposition(signals.signalState, Signal.SIGUSR1, SignalDisposition.HANDLE)
  requestSignal(signals, Signal.SIGUSR1)
  const id = reserve(lane)
  expect(await result(lane, id)).toBe(0)
  const ticket = f.tickets[0]!
  const { reservation } = ticket
  expect(reservation.threaded?.entry).toEqual({ tid, startArg })
  expect(reservation.threaded?.task).toBeGreaterThan(main.row.pid)
  expect(ticket.transport).toBeUndefined()
  expect(f.env.processTable.getProcess(reservation.contextKey)).toBeUndefined()
  expect(await result(main.lane, reserve(main.lane))).toBe(-EAGAIN)
  expect(await result(main.lane, finish(main.lane, id))).toBe(-EAGAIN)
  const copied = Promise.withResolvers<void>()
  f.hooks.copy = async () => {
    expect(Atomics.load(leaderControl, CopyWord.REQUEST)).toBe(id)
    expect(Atomics.load(peer, CopyWord.REQUEST)).toBe(NO_COPY)
    expect(Atomics.load(leaderControl, CopyWord.PRODUCER)).toBe(ProducerState.COPYING)
    copied.resolve()
  }
  f.hooks.prepare = async () => {
    expect(Atomics.load(leaderControl, CopyWord.REQUEST)).toBe(NO_COPY)
    expect(Atomics.load(leaderControl, CopyWord.PRODUCER)).toBe(ProducerState.FREE)
  }
  const reply = finish(lane, id)
  await copied.promise
  const ready = await ticket.ready
  expect(lane.result(reply)).toBeUndefined()
  ready()
  expect(permit(ticket.child)).toBe(PermitState.GRANTED)
  expect(lane.result(reply)).toBe(reservation.pid)
  expect(signalPending(signals)).toBeTrue()
  expect(signalPending(f.lookup(reservation.pid)!.signals)).toBeFalse()
  const child = new OwnerRequestLane(ticket.child, f.doorbell)
  expect(await result(child, child.publish(encodeOwnerThreadSpawn(startArg, true)))).toBe(-EAGAIN)
  expect(await result(child, reserve(child))).toBe(-ENOSYS)
  const phaseOne = child.publishFixed(writeOwnerForkReserveFixed(child.scratch), false)
  expect(await result(child, phaseOne)).toBe(-ENOSYS)
})

test("a fork copies every resource limit inside the copy fence", async () => {
  const { main, lane, env, rootKey, tickets, hooks, doorbell } = await threadedOwner()
  const exchange = async (caller: OwnerRequestLane, next?: ResourceLimit) => {
    const id = caller.publish(encodeOwnerPrlimit(Resource.CORE, next))
    expect(await result(caller, id)).toBe(0)
    return decodeLimitReply(caller.reply(id))
  }
  const atFork: ResourceLimit = { cur: 10n, max: 100n }
  const afterFork: ResourceLimit = { cur: 1n, max: 2n }
  await exchange(main.lane, atFork)
  env.processTable.exchangeFileLimit(rootKey, atFork)
  hooks.prepare = async () => {
    // The parent's threads run again here, before the child is published.
    env.processTable.exchangeFileLimit(rootKey, afterFork)
    expect(await exchange(main.lane, afterFork)).toEqual(atFork)
  }
  const id = reserve(lane)
  expect(await result(lane, id)).toBe(0)
  const reply = finish(lane, id)
  const ticket = tickets[0]!
  const ready = await ticket.ready
  ready()
  expect(await result(lane, reply)).toBe(ticket.reservation.pid)
  const child = new OwnerRequestLane(ticket.child, doorbell)
  expect(await exchange(child)).toEqual(atFork)
  expect(env.processTable.exchangeFileLimit(ticket.reservation.contextKey)).toEqual(atFork)
  expect(await exchange(main.lane)).toEqual(afterFork)
})

test("a demux peer can settle its owner lane and stop while the main fork is acquiring", async () => {
  const { main, peer, service, rootKey, pages, tickets } = await threadedOwner()
  const { lane, transport } = main
  const id = reserve(lane)
  expect(await result(lane, id)).toBe(0)
  Atomics.store(peer, CopyWord.WRITER, WriterState.ACTIVE)
  const reply = finish(lane, id)
  await eventually(() => Atomics.load(peer, CopyWord.REQUEST), id)
  service.handle({ type: OwnerControlType.RETIRE_IMAGE, key: secondaryKey })
  await eventually(
    () =>
      pages.some(
        (event) => event.type === OwnerPageType.IMAGE_SETTLED && event.key === secondaryKey,
      ),
    true,
  )
  const attempt = tickets[0]!
  expect(attempt.rollbacks).toEqual([])
  expect(attempt.transport).toBeUndefined()
  expect(lane.result(reply)).toBeUndefined()
  service.handle({
    type: OwnerControlType.IMAGE_STOPPED,
    key: secondaryKey,
    root: rootKey,
    logicalPid: transport.pid,
    pid: transport.pid,
    generation: transport.generation,
  })
  const ready = await attempt.ready
  ready()
  expect(lane.result(reply)).toBe(attempt.reservation.pid)
})

test("an active external producer refuses finish and disposes the reserve attachment once", async () => {
  const { leaderControl, main, tickets, pages, env } = await threadedOwner()
  const { lane } = main
  Atomics.store(leaderControl, CopyWord.PRODUCER, ProducerState.MAPPED)
  const body = encodeSnapshotReserve({ ...continuationBody, launchData: true })
  const id = lane.publish(body, () => {})
  expect(await result(lane, id)).toBe(0)
  expect(await result(lane, finish(lane, id))).toBe(-EAGAIN)
  expect(tickets[0]?.transport).toBeUndefined()
  expect(tickets[0]?.rollbacks).toHaveLength(1)
  expect(env.processTable.getProcess(tickets[0]!.reservation.contextKey)).toBeUndefined()
  expect(pages.filter((m) => m.type === OwnerPageType.REFUSED && m.id === id)).toHaveLength(1)
  expect(Atomics.load(leaderControl, CopyWord.PRODUCER)).toBe(ProducerState.MAPPED)
})

test("deadline joins the last page read before releasing writers and rewinding", async () => {
  const { leaderControl, lane, hooks, tickets, deadlines } = await threadedOwner()
  const id = reserve(lane)
  expect(await result(lane, id)).toBe(0)
  const started = Promise.withResolvers<void>()
  const complete = Promise.withResolvers<void>()
  hooks.copy = () => {
    started.resolve()
    return complete.promise
  }
  const reply = finish(lane, id)
  await started.promise
  deadlines.at(-1)!.expire()
  await eventually(() => tickets[0]!.rollbacks.length, 1)
  expect(Atomics.load(leaderControl, CopyWord.REQUEST)).toBe(id)
  expect(lane.result(reply)).toBeUndefined()
  complete.resolve()
  expect(await result(lane, reply)).toBe(-EAGAIN)
  expect(Atomics.load(leaderControl, CopyWord.REQUEST)).toBe(NO_COPY)
  expect(tickets[0]!.transport).toBeUndefined()
})

test("a competing main exec seal revokes a hidden secondary restore before publication", async () => {
  const { lane, main, tickets, lookup, env } = await threadedOwner()
  const id = reserve(lane)
  expect(await result(lane, id)).toBe(0)
  const reply = finish(lane, id)
  const attempt = tickets[0]!
  const ready = await attempt.ready
  expect(claimArbiterExecing(main.row.signals.arbiter, MAIN_THREAD_ID)).toBeTrue()
  ready()
  await eventually(() => env.processTable.getProcess(attempt.reservation.contextKey), undefined)
  expect(permit(attempt.child)).toBe(PermitState.REVOKED)
  expect(lookup(attempt.reservation.pid)).toBeUndefined()
  expect(attempt.adoptions).toEqual([])
  expect(lane.result(reply)).toBeUndefined()
})

async function forkWithWriter() {
  const f = await threadedOwner()
  const { rootKey, leader, service, env, lane } = f
  const pipe = new PipeController({ registry: f.pipes, capacity: 64 })
  const reader = pipe.retain(leader.pid, PipeDirection.READ)
  const writer = pipe.retain(leader.pid, PipeDirection.WRITE)
  cleanup.push(async () => {
    reader.close()
    writer.close()
    pipe.dispose()
  })
  const handle = pipe.sharedHandle()
  const rings = new SharedPipe(handle)
  service.handle({ type: OwnerControlType.PIPE_REGISTER, root: rootKey, pipe: handle })
  // This slot is owned by the image. A relayed end would already have a kernel hold.
  const table = env.processTable.requireProcess(rootKey).fds
  const fd = table.installEndpoint({
    kind: SlotKind.PIPE,
    endpointId: 0,
    secondary: true,
    cloexec: false,
    grant: { base: RIGHT_FD_WRITE, inheriting: 0n },
  })
  const body = encodeSnapshotReserve({
    ...continuationBody,
    bindings: [
      {
        fd,
        reference: 0,
        rightsBase: RIGHT_FD_WRITE,
        rightsInheriting: 0n,
        sourceSlot: { fd, incarnation: table.require(fd).slotIncarnation },
      },
    ],
    resources: [
      {
        kind: ResourceKind.PIPE,
        pipeId: handle.id,
        mode: writer.mode,
        slot: writer.slot,
        incarnation: writer.incarnation,
      },
    ],
  })
  const id = lane.publish(body, () => {})
  expect(await result(lane, id)).toBe(0)
  const attempt = f.tickets[0]!
  const held = () => rings.holderPresent(attempt.reservation.pid, PipeDirection.WRITE)
  expect(held()).toBeFalse()
  const closeParent = () => {
    table.close(fd)
    writer.close()
  }
  return { ...f, id, pipe, reader, attempt, held, closeParent }
}

test("a peer closing its last writer on fence release leaves the child writer intact", async () => {
  const { lane, hooks, leaderControl, id, held, closeParent, reader, attempt, pipe } =
    await forkWithWriter()
  const request = () => Atomics.load(leaderControl, CopyWord.REQUEST)
  let heldAtCopy = false
  hooks.copy = async () => {
    heldAtCopy = request() === id && held()
  }
  let releasedBeforePrepare = false
  hooks.prepare = async () => {
    releasedBeforePrepare = request() === NO_COPY
    closeParent()
  }
  const reply = finish(lane, id)
  const ready = await attempt.ready
  expect(heldAtCopy).toBeTrue()
  expect(releasedBeforePrepare).toBeTrue()
  expect(tryReadStream(reader)).toBe(-EAGAIN)
  ready()
  expect(lane.result(reply)).toBe(attempt.reservation.pid)
  const writers = committedReservations(attempt.transport!.resources as CommittedResource[])
  expect(writers).toHaveLength(1)
  pipe.release(writers[0]!)
  await eventually(() => tryReadStream(reader), 0)
})

test("a failed copy releases the writer retained at the cut", async () => {
  const { lane, hooks, id, held, closeParent, reader, attempt } = await forkWithWriter()
  let retained = false
  hooks.copy = async () => {
    retained = held()
    throw new Error("copy refused")
  }
  expect(await result(lane, finish(lane, id))).toBe(-EAGAIN)
  expect(retained).toBeTrue()
  expect(attempt.transport).toBeUndefined()
  expect(held()).toBeFalse()
  closeParent()
  await eventually(() => tryReadStream(reader), 0)
})
