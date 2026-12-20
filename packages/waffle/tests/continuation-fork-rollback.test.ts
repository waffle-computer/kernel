import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { E2BIG, EAGAIN, EIO } from "../core/control/errno.js"
import { CopyWord, NO_COPY } from "../core/control/park-lane.js"
import { RUNTIME_FD_BASE } from "../core/fd-numbering.js"
import { RIGHT_FD_WRITE } from "../core/rights.js"
import { PipeDirection, SlotKind } from "../core/slot-kind.js"
import { committedReservations, type CommittedResource } from "../proc/owner/attachment.js"
import { FORK_PART_DECODED, type KernelLaneStep } from "../proc/owner/kernel-lane.js"
import { OwnerControlType, OwnerPageType } from "../proc/owner/message-types.js"
import { encodeThreadedReserve } from "../proc/owner/continuation/sources.js"
import { SharedPipe } from "../proc/pipe/shared-pipe.js"
import { PipeController } from "../proc/pipes.js"
import { Errno } from "../vfs/errno.js"
import {
  AuthorityOpcode,
  LANE_CONTROL_BYTES,
  LANE_PAYLOAD_BYTES,
  LaneState,
  WORD_ARG0_LO,
  WORD_ARG1_LO,
  WORD_ERRNO,
  WORD_FRAME_LEN,
  WORD_OPCODE,
  WORD_REPLY_FLAGS,
  WORD_RES_LO,
  WORD_STATE,
} from "../vfs/transport/lane-layout.js"
import {
  continuationBody,
  continuationOwner,
  finish,
  result,
} from "./fixtures/continuation-owner.js"
import { PARENT, pipeFixture } from "./fixtures/continuation-pipe.js"
import { eventually, TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import { readAdmission } from "./fixtures/s2a2-harness.js"

setDefaultTimeout(TEST_CAP_MS)
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!()
})

const FIRST_REPLY = 0
const LAST = RUNTIME_FD_BASE - 1
const WireFault = {
  KEY: "wrong echo",
  TRUNCATED: "truncated slot",
  EMPTY: "no progress",
  REPEATED: "repeated position",
  SKIPPED: "skipped position",
  ERRNO: "collect errno",
  RELEASE: "cleanup failed",
} as const
type WireFault = (typeof WireFault)[keyof typeof WireFault]
const Fault = {
  ...WireFault,
  DEADLINE: "expired between parts",
  INFLIGHT: "expired during collect",
  RETIRE: "caller retired",
  LOST: "lost before publish",
  PUBLISHED: "lost under collect",
  RETIRE_INFLIGHT: "caller retired during collect",
  COPY: "copy failed",
  TRANSFER: "second transfer refused",
} as const
type Fault = (typeof Fault)[keyof typeof Fault]

function corrupt(fault: WireFault, ctrl: Int32Array) {
  const header = new DataView(ctrl.buffer, LANE_CONTROL_BYTES)
  switch (fault) {
    case Fault.KEY:
      Atomics.add(ctrl, WORD_RES_LO, 1)
      break
    case Fault.TRUNCATED:
      Atomics.sub(ctrl, WORD_FRAME_LEN, 1)
      break
    case Fault.EMPTY:
      header.setUint16(4, 0, true)
      break
    case Fault.REPEATED:
      header.setUint16(0, 0, true)
      break
    case Fault.SKIPPED:
      header.setUint16(0, header.getUint16(0, true) + 1, true)
      break
    case Fault.ERRNO:
    case Fault.RELEASE:
      Atomics.store(ctrl, WORD_ERRNO, Errno.EIO)
      break
  }
}

function injection(fault: Fault, cut: number) {
  const paused = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  cleanup.push(async () => resume.resolve())
  const retirements: number[] = []
  const fences: number[] = []
  let parts = 0
  let injected = false
  const barrier = async (step: KernelLaneStep, sab: SharedArrayBuffer) => {
    const ctrl = new Int32Array(sab)
    const op = Atomics.load(ctrl, WORD_OPCODE)
    if (step === "publishing" && op === AuthorityOpcode.RETIRE_CONTEXT) {
      const key = Atomics.load(ctrl, WORD_ARG1_LO)
      if (key) retirements.push(key)
      else fences.push(Atomics.load(ctrl, WORD_ARG0_LO))
    }
    if (injected || fault === Fault.COPY || fault === Fault.TRANSFER) return
    if (step === FORK_PART_DECODED) parts++
    if (parts !== cut) return
    const between = fault === Fault.DEADLINE || fault === Fault.RETIRE
    const target =
      cut === FIRST_REPLY ? AuthorityOpcode.STAGE_CONTEXT : AuthorityOpcode.COLLECT_FORK
    if (!between && op !== target) return
    if (between && step !== FORK_PART_DECODED) return
    if (!between && step !== (fault === Fault.LOST ? "publishing" : "waiting")) return
    injected = true
    if (
      between ||
      fault === Fault.LOST ||
      fault === Fault.PUBLISHED ||
      fault === Fault.INFLIGHT ||
      fault === Fault.RETIRE_INFLIGHT
    ) {
      paused.resolve()
      return resume.promise
    }
    await eventually(() => Atomics.load(ctrl, WORD_STATE), LaneState.DONE)
    if (fault === Fault.RELEASE) {
      paused.resolve()
      await resume.promise
    }
    if (cut === FIRST_REPLY) Atomics.store(ctrl, WORD_REPLY_FLAGS, 0)
    else corrupt(fault, ctrl)
  }
  return { barrier, paused: paused.promise, resume: resume.resolve, retirements, fences }
}

async function attempt(fault: Fault, cut: number) {
  const probe = injection(fault, cut)
  const pipe = await pipeFixture(cleanup, {
    inheritReader: true,
    capacity: RUNTIME_FD_BASE,
    rejectRelease: fault === Fault.RELEASE,
  })
  const owner = await continuationOwner(cleanup, {
    threaded: true,
    env: pipe.env,
    contextKey: PARENT,
    kernelBarrier: probe.barrier,
  })
  const { leader, main, service, hooks } = owner
  const { lane } = main
  const source = pipe.table.requireProcess(PARENT).fds
  const local = new PipeController({ registry: owner.pipes, capacity: 64 })
  const writer = local.retain(leader.pid, PipeDirection.WRITE)
  const reader = local.retain(leader.pid, PipeDirection.READ)
  cleanup.push(async () => {
    reader.close()
    writer.close()
    local.dispose()
  })
  const handle = local.sharedHandle()
  const rings = new SharedPipe(handle)
  service.handle({ type: OwnerControlType.PIPE_REGISTER, root: owner.rootKey, pipe: handle })
  const fd = source.installEndpoint(
    {
      kind: SlotKind.PIPE,
      endpointId: 0,
      secondary: true,
      cloexec: false,
      grant: { base: RIGHT_FD_WRITE, inheriting: 0n },
    },
    4,
  )
  source.dup2(fd, LAST)
  const reserve = (numbers: number[]) =>
    lane.publish(
      encodeThreadedReserve({
        ...continuationBody,
        bindings: numbers.map((fd) => ({
          fd,
          reference: 0,
          rightsBase: RIGHT_FD_WRITE,
          rightsInheriting: 0n,
          sourceSlot: { fd, incarnation: source.require(fd).slotIncarnation },
        })),
        resources: [
          {
            kind: "pipe",
            pipeId: handle.id,
            mode: writer.mode,
            slot: writer.slot,
            incarnation: writer.incarnation,
          },
        ],
      }),
      () => {},
    )
  const id = reserve([fd, LAST])
  expect(await result(lane, id)).toBe(0)
  const ticket = owner.tickets[0]!
  const { pid, contextKey } = ticket.reservation
  const held = () => rings.holderPresent(pid, PipeDirection.WRITE)
  source.dup2(fd, 0, { cloexec: true })
  source.narrowGrant(0, 0n, 0n)
  const file = await pipe.parent.open("/file", { access: "readwrite", create: true })
  source.dup2(file, fd)
  for (let n = file + 1; n < LAST; n++) source.dup2(file, n, { cloexec: n <= 2005 })
  let copies = 0
  hooks.copy = async () => {
    copies++
    if (fault === Fault.COPY && copies === 1) {
      expect(held()).toBeTrue()
      throw new Error("copy failed")
    }
  }
  let heldAtRollback = false
  if (fault === Fault.TRANSFER) {
    // A terminal without a live owner fails after the child's local writer was reserved.
    source.installEndpoint(
      {
        kind: SlotKind.TTY,
        endpointId: 1,
        secondary: false,
        cloexec: false,
        grant: { base: RIGHT_FD_WRITE, inheriting: 0n },
      },
      fd,
    )
    hooks.rollback = async () => {
      heldAtRollback = held()
      source.dup2(file, fd)
    }
  }
  const rollback = Promise.withResolvers<void>()
  if (fault === Fault.ERRNO) hooks.rollback = () => rollback.promise
  cleanup.push(async () => rollback.resolve())
  const reply = finish(lane, id)
  return {
    probe,
    pipe,
    owner,
    ticket,
    contextKey,
    pid,
    lane,
    reply,
    rollback,
    held,
    copies: () => copies,
    heldAtRollback: () => heldAtRollback,
    async retry() {
      const retryId = reserve([0, LAST])
      expect(await result(lane, retryId)).toBe(0)
      const again = owner.tickets[1]!
      const next = finish(lane, retryId)
      const ready = await again.ready
      const transport = again.transport!
      const bindings = transport.bindings
      expect(bindings).toHaveLength(RUNTIME_FD_BASE)
      expect(bindings[0]?.reference).toBe(bindings[LAST]?.reference)
      expect(bindings[0]?.rightsBase).toBe(0n)
      expect(bindings[LAST]?.rightsBase).toBe(RIGHT_FD_WRITE)
      expect(bindings[fd]?.reference).not.toBe(bindings[0]?.reference)
      const reservations = committedReservations(transport.resources as CommittedResource[])
      expect(reservations).toHaveLength(1)
      ready()
      expect(await result(lane, next)).toBe(again.reservation.pid)
      local.release(reservations[0]!)
      await pipe.table.retireStagedContext(again.reservation.contextKey)
    },
  }
}

type Attempt = Awaited<ReturnType<typeof attempt>>
function hidden(f: Pick<Attempt, "owner" | "ticket" | "pid" | "lane" | "reply">) {
  expect(f.owner.lookup(f.pid)).toBeUndefined()
  expect(f.ticket.adoptions).toEqual([])
  expect(f.lane.result(f.reply)).toBeUndefined()
  expect(readAdmission(f.owner.leader.directory)).toMatchObject({ active: 0n, reserved: 1n })
  expect(f.ticket.transport).toBeUndefined()
}

async function verifyFailure(fault: Fault, cut: number) {
  const f = await attempt(fault, cut)
  const { owner, probe, pipe, ticket, lane, reply, contextKey } = f
  const retiring = fault === Fault.RETIRE || fault === Fault.RETIRE_INFLIGHT
  if (fault === Fault.DEADLINE || fault === Fault.INFLIGHT || retiring) {
    await probe.paused
    if (retiring)
      owner.service.handle({
        type: OwnerControlType.RETIRE_IMAGE,
        key: owner.main.registration.key,
      })
    else owner.deadlines[0]!.expire()
    await eventually(() => ticket.rollbacks.length, 1)
    hidden(f)
    probe.resume()
  }
  if (fault === Fault.RELEASE) {
    await probe.paused
    await pipe.afterHold()
    probe.resume()
  }
  await pipe.retiring
  hidden(f)
  expect(pipe.acquired).toHaveLength(2)
  expect(f.held()).toBeFalse()
  expect(f.copies()).toBe(fault === Fault.COPY ? 1 : 0)
  pipe.release()
  if (fault === Fault.ERRNO) {
    await eventually(() => ticket.rollbacks.length, 1)
    hidden(f)
    expect(ticket.rollbacks[0]).toMatchObject({ errno: EIO })
    expect(probe.fences).toEqual([])
    f.rollback.resolve()
  }
  if (fault === Fault.RELEASE) {
    await eventually(() => owner.diagnostics().length, 1)
    hidden(f)
    const primary =
      cut === FIRST_REPLY ? "Unexpected STAGE_CONTEXT reply flags" : "COLLECT_FORK failed"
    expect(ticket.rollbacks).toHaveLength(1)
    expect(ticket.rollbacks[0]).toMatchObject({ errno: EIO, message: primary })
    expect(owner.diagnostics()[0]).toMatchObject({
      primary: expect.stringContaining(primary),
      cleanup: expect.stringContaining("RETIRE_CONTEXT failed"),
    })
    expect(probe.retirements).toEqual([contextKey])
    expect(probe.fences).toEqual([contextKey])
    expect(pipe.retired.toSorted()).toEqual(pipe.acquired.toSorted())
    await expect(pipe.table.retireStagedContext(contextKey)).rejects.toThrow()
    return
  }
  if (retiring) {
    await eventually(
      () =>
        owner.pages.some(
          (m) => m.type === OwnerPageType.IMAGE_SETTLED && m.key === owner.main.registration.key,
        ),
      true,
    )
    expect(lane.result(reply)).toBeUndefined()
  } else expect(await result(lane, reply)).toBe(-EAGAIN)
  expect(pipe.retired.toSorted()).toEqual(pipe.acquired.toSorted())
  expect(new Set(pipe.acquired).size).toBe(2)
  expect(pipe.table.getProcess(contextKey)).toBeUndefined()
  expect(owner.pipes.enrolledPids()).not.toContain(f.pid)
  expect(ticket.rollbacks).toHaveLength(1)
  if (fault === Fault.TRANSFER) expect(f.heldAtRollback()).toBeTrue()
  if (fault === Fault.COPY) expect(ticket.rollbacks[0]).toMatchObject({ message: "copy failed" })
  const decoded = fault === Fault.COPY || fault === Fault.TRANSFER
  expect(probe.retirements).toEqual(decoded ? [] : [contextKey])
  expect(probe.fences).toEqual([contextKey])
  expect(owner.errors).toEqual([])
  expect(readAdmission(owner.leader.directory)).toMatchObject({ active: 0n, reserved: 0n })
  if (!retiring) await f.retry()
}

async function verifyLoss(fault: Fault, cut: number) {
  const f = await attempt(fault, cut)
  await f.probe.paused
  const { service, main } = f.owner
  service.handle({ type: OwnerControlType.VFS_OWNER_LOST })
  f.probe.resume()
  await eventually(() => f.ticket.rollbacks.length, 1)
  hidden(f)
  expect(f.copies()).toBe(0)
  const stopped = f.pipe.table.retireStagedContext(f.contextKey)
  await f.pipe.retiring
  f.pipe.release()
  await stopped
  hidden(f)
  service.handle({ type: OwnerControlType.KERNEL_STOPPED })
  expect(await result(f.lane, f.reply)).toBe(-EAGAIN)
  expect(Atomics.load(new Int32Array(main.registration.copyControl!), CopyWord.REQUEST)).toBe(
    NO_COPY,
  )
  expect(readAdmission(f.owner.leader.directory).reserved).toBe(0n)
  expect(f.pipe.retired.toSorted()).toEqual(f.pipe.acquired.toSorted())
  const fresh = await f.pipe.env.attachAuthority()
  const key = f.contextKey + 1
  const retry = await fresh.kernel.stageContext({
    parentContextKey: PARENT,
    childContextKey: key,
    task: { taskPid: f.pid + 1 },
    dropCloexec: false,
    forkSnapshot: true,
  })
  expect(retry.forkSlots).toHaveLength(RUNTIME_FD_BASE)
  await fresh.kernel.retireStagedContext(key)
}

test("an invalid first fork reply and failed release keep both causes", () =>
  verifyFailure(Fault.RELEASE, FIRST_REPLY))

test("an oversized first fork slot retains E2BIG when both pipe releases fail", async () => {
  const pipe = await pipeFixture(cleanup, { inheritReader: true, rejectRelease: true })
  const fd = await pipe.parent.open("/", { access: "read", directory: true })
  expect(fd).toBe(0)
  const fds = pipe.table.requireProcess(PARENT).fds
  const { base, inheriting } = fds.require(fd).grant
  // The name fits a u16, but the first part with its cwd and directory slot is one byte too long.
  fds.narrowGrant(fd, base, inheriting, {
    preopen: "x".repeat(LANE_PAYLOAD_BYTES - 10 - 34 - 2 + 1),
  })
  const released: number[] = []
  const unsubscribe = pipe.table.onContextRelease((key) => released.push(key))
  cleanup.push(async () => unsubscribe())
  const replies: [opcode: number, arg0: number, arg1: number, errno: number][] = []
  const owner = await continuationOwner(cleanup, {
    env: pipe.env,
    contextKey: PARENT,
    threaded: true,
    async kernelBarrier(step, sab) {
      if (step !== "waiting") return
      const ctrl = new Int32Array(sab)
      await eventually(() => Atomics.load(ctrl, WORD_STATE), LaneState.DONE)
      replies.push([
        Atomics.load(ctrl, WORD_OPCODE),
        Atomics.load(ctrl, WORD_ARG0_LO),
        Atomics.load(ctrl, WORD_ARG1_LO),
        Atomics.load(ctrl, WORD_ERRNO),
      ])
    },
  })
  const { lane } = owner.main
  const id = lane.publish(encodeThreadedReserve(continuationBody))
  expect(await result(lane, id)).toBe(0)
  const ticket = owner.tickets[0]!
  const { contextKey, pid } = ticket.reservation
  const reply = finish(lane, id)
  const child = { owner, ticket, pid, lane, reply }
  await pipe.retiring
  hidden(child)
  expect(ticket.rollbacks).toEqual([])
  expect(replies).toEqual([])
  expect(new Set(pipe.acquired).size).toBe(2)
  await pipe.afterHold()
  pipe.release()
  await eventually(() => owner.diagnostics().length, 1)
  hidden(child)
  expect(owner.procfs.getProcess(pid)).toBeUndefined()
  expect(pipe.table.getProcess(contextKey)).toBeUndefined()
  expect(released).toEqual([contextKey])
  expect(pipe.acquired).toHaveLength(2)
  expect(pipe.retired.toSorted()).toEqual(pipe.acquired.toSorted())
  // The authority retires inside STAGE_CONTEXT. Only the allocation fence crosses the lane next.
  expect(pipe.env.spawns.calls.lane).toBe(3)
  expect(replies).toEqual([
    [AuthorityOpcode.STAGE_CONTEXT, PARENT, contextKey, Errno.E2BIG],
    [AuthorityOpcode.RETIRE_CONTEXT, contextKey, 0, Errno.EIO],
  ])
  expect(ticket.rollbacks).toHaveLength(1)
  expect(ticket.rollbacks[0]).toMatchObject({ errno: E2BIG, message: "STAGE_CONTEXT failed" })
  expect(owner.diagnostics()[0]).toMatchObject({
    primary: expect.stringContaining("STAGE_CONTEXT failed"),
    cleanup: expect.stringContaining("RETIRE_CONTEXT failed"),
  })
})

for (const cut of [1, 2]) {
  for (const fault of Object.values(Fault)) {
    if ((fault === Fault.COPY || fault === Fault.TRANSFER) && cut === 1) continue
    test(`${fault} after part ${cut} of 3`, () =>
      fault === Fault.LOST || fault === Fault.PUBLISHED
        ? verifyLoss(fault, cut)
        : verifyFailure(fault, cut))
  }
}
