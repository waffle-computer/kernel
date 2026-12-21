import { afterEach, expect, test } from "bun:test"
import { FORK_PART_DECODED, type KernelLaneStep } from "../proc/owner/kernel-lane.js"
import {
  AuthorityOpcode,
  LANE_CONTROL_BYTES,
  LaneState,
  ReplyFlagBit,
  WORD_ARG1_LO,
  WORD_FRAME_LEN,
  WORD_OPCODE,
  WORD_REPLY_FLAGS,
  WORD_STATE,
} from "../vfs/transport/lane-layout.js"
import {
  continuationBody,
  continuationOwner,
  finish,
  result,
} from "./fixtures/continuation-owner.js"
import { encodeSnapshotReserve } from "../proc/owner/continuation/sources.js"
import { EAGAIN } from "../core/control/errno.js"
import { eventually } from "./fixtures/relay-lanes.js"
import { readAdmission } from "./fixtures/s2a2-harness.js"
import { open, stagedFifo } from "./fixtures/staged-fifo.js"

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!()
})

const { FORK_SNAPSHOT, FORK_MORE, STAGE_PENDING } = ReplyFlagBit
const combinations = [
  FORK_MORE,
  FORK_SNAPSHOT | STAGE_PENDING,
  FORK_MORE | STAGE_PENDING,
  FORK_SNAPSHOT | FORK_MORE | STAGE_PENDING,
]

function rewrite(opcode: number, flags: number, length?: number) {
  const retired: number[] = []
  const barrier = async (step: KernelLaneStep, sab: SharedArrayBuffer) => {
    const ctrl = new Int32Array(sab)
    const op = Atomics.load(ctrl, WORD_OPCODE)
    if (step === "publishing" && op === AuthorityOpcode.RETIRE_CONTEXT) {
      const key = Atomics.load(ctrl, WORD_ARG1_LO)
      if (key) retired.push(key)
    }
    if (step === FORK_PART_DECODED) throw new Error("unexpected partial reply")
    if (step !== "waiting" || op !== opcode) return
    await eventually(() => Atomics.load(ctrl, WORD_STATE), LaneState.DONE)
    Atomics.store(ctrl, WORD_REPLY_FLAGS, flags)
    if (length === undefined) return
    new Uint8Array(sab, LANE_CONTROL_BYTES, length).fill(0)
    Atomics.store(ctrl, WORD_FRAME_LEN, length)
  }
  return { retired, barrier }
}

// Two zero u16 counts and an absent cwd form a complete ordinary stage reply.
const ORDINARY_EMPTY_TABLE = 5
const malformedFork = combinations
  .concat(STAGE_PENDING, FORK_SNAPSHOT | FORK_MORE)
  .map((flags) => ({ flags, length: undefined as number | undefined }))
malformedFork.push({ flags: 0, length: 0 }, { flags: 0, length: ORDINARY_EMPTY_TABLE })
for (const { flags, length } of malformedFork) {
  test(`a fork with flags ${flags} and ${length ?? "original"} bytes retires before publication`, async () => {
    const probe = rewrite(AuthorityOpcode.STAGE_CONTEXT, flags, length)
    const f = await continuationOwner(cleanup, { threaded: true, kernelBarrier: probe.barrier })
    const { lane } = f.main
    let copies = 0
    f.hooks.copy = async () => {
      copies++
    }
    const id = lane.publish(encodeSnapshotReserve(continuationBody))
    expect(await result(lane, id)).toBe(0)
    const ticket = f.tickets[0]!
    const { contextKey, pid } = ticket.reservation
    expect(await result(lane, finish(lane, id))).toBe(-EAGAIN)
    expect(copies).toBe(0)
    expect(probe.retired).toEqual([contextKey])
    expect(f.env.processTable.getProcess(contextKey)).toBeUndefined()
    expect(ticket.transport).toBeUndefined()
    expect(ticket.adoptions).toEqual([])
    expect(f.lookup(pid)).toBeUndefined()
    expect(readAdmission(f.leader.directory)).toMatchObject({ active: 0n, reserved: 0n })
  })
}

for (const flags of combinations.concat(FORK_SNAPSHOT, FORK_SNAPSHOT | FORK_MORE)) {
  test(`an ordinary direct reply with fork flags ${flags} cannot publish or park`, async () => {
    const { env, image, child } = await stagedFifo(cleanup)
    const probe = rewrite(AuthorityOpcode.STAGE_CONTEXT, flags)
    const { kernel, sab } = await env.attachAuthority((step) => probe.barrier(step, sab))
    let registered = false
    const stage = kernel.stageSpawnContext(
      { parentContextKey: image.contextKey, childContextKey: child },
      () => {
        registered = true
        return AbortSignal.abort()
      },
    )
    await expect(stage).rejects.toThrow()
    expect(registered).toBeFalse()
    expect(probe.retired).toEqual([child])
    expect(env.processTable.getProcess(child)).toBeUndefined()
    expect(kernel.hasPendingStages).toBeFalse()
  })
}

for (const flags of combinations.concat(STAGE_PENDING, FORK_SNAPSHOT, FORK_SNAPSHOT | FORK_MORE)) {
  test(`a parked spawn refuses a collected reply with fork flags ${flags}`, async () => {
    const { env, image, child } = await stagedFifo(cleanup)
    const probe = rewrite(AuthorityOpcode.COLLECT_STAGED, flags)
    const { kernel, sab } = await env.attachAuthority((step) => probe.barrier(step, sab))
    const stage = kernel.stageSpawnContext(
      {
        parentContextKey: image.contextKey,
        childContextKey: child,
        actions: [{ ...open("/p", "read"), nonBlock: true }],
      },
      () => new AbortController().signal,
    )
    await expect(stage).rejects.toThrow()
    expect(kernel.hasPendingStages).toBeFalse()
    await kernel.retireStagedContext(child)
    expect(probe.retired).toEqual([child])
    expect(env.processTable.getProcess(child)).toBeUndefined()
  })
}
