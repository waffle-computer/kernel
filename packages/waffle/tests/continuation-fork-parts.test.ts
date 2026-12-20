import { E2BIG } from "../core/control/errno.js"
import { afterEach, expect, test } from "bun:test"
import { RUNTIME_FD_BASE } from "../core/fd-numbering.js"
import { FDFLAG_NONBLOCK } from "../core/fd-flags.js"
import { Errno } from "../vfs/errno.js"
import { STATUS_FLAG_NONBLOCK, slotTableByteLength } from "../vfs/kernel/index.js"
import type { StageForkSlot } from "../vfs/kernel/process-table.js"
import { StageCompletions } from "../vfs/kernel/stage-completions.js"
import { packTaskBinding } from "../vfs/kernel/task-binding.js"
import { dispatchAuthorityFrame } from "../vfs/transport/authority-lane.js"
import { decodeForkPart } from "../vfs/transport/fork-snapshot.js"
import { idleLane } from "../vfs/transport/dispatcher-state.js"
import {
  AuthorityOpcode,
  WORD_OPCODE,
  createLaneView,
  LANE_PAYLOAD_BYTES,
  LANE_TOTAL_BYTES,
  ReplyFlagBit,
  StageContextFlagBit,
} from "../vfs/transport/lane-layout.js"
import { ROOT_CALLER } from "../vfs/types.js"
import { FORK_PART_DECODED } from "../proc/owner/kernel-lane.js"
import { createKernelEnv, type KernelEnv } from "./helpers/authority-kernel-env.js"
import { forkStage } from "./fixtures/continuation-stage.js"
import { open, stagedFifo } from "./fixtures/staged-fifo.js"

const PARENT = 50
const CHILD = 51
const LAST = RUNTIME_FD_BASE - 1
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!()
})

async function largeTable() {
  const env = await createKernelEnv()
  cleanup.push(() => env.dispose())
  const { client } = env.attachGuest(
    { ...ROOT_CALLER, contextKey: PARENT },
    new SharedArrayBuffer(slotTableByteLength(RUNTIME_FD_BASE)),
  )
  const fds = env.processTable.requireProcess(PARENT).fds
  return { env, client, fds }
}

function attachment(env: KernelEnv, parent = PARENT) {
  const table = env.processTable
  const ready = Promise.withResolvers<void>()
  let listeners = 0
  const stages = new StageCompletions(
    {
      stageContext: table.stageContext.bind(table),
      getProcess: table.getProcess.bind(table),
      retireStagedContext: table.retireStagedContext.bind(table),
      onContextRelease(listener) {
        const unsubscribe = table.onContextRelease(listener)
        listeners++
        return () => {
          listeners--
          unsubscribe()
        }
      },
    },
    ready.resolve,
  )
  const view = createLaneView(1, new SharedArrayBuffer(LANE_TOTAL_BYTES))
  const state = idleLane(
    view,
    undefined,
    async (request) => {
      if (request.type === "stageContext") return table.stageContext({ ...request, port: 1 })
      if (request.type === "retireStagedContext")
        return table.retireStagedContext(request.contextKey)
      throw new Error("unexpected authority request")
    },
    parent,
    1n,
  )
  state.stages = stages
  cleanup.push(async () => stages.close())
  async function send(opcode: number, key: number, start = 0) {
    const initial = opcode === AuthorityOpcode.STAGE_CONTEXT
    let flags = 0
    let bytes = new Uint8Array()
    await dispatchAuthorityFrame(
      state,
      {
        opcode,
        arg0: BigInt(initial ? parent : key),
        arg1: BigInt(initial ? key : start),
        arg2: initial ? packTaskBinding({ taskPid: key }) : 0n,
        flags: initial ? StageContextFlagBit.FORK_SNAPSHOT | StageContextFlagBit.INCLUDE_CWD : 0,
        frameLen: 0,
        payload: new Uint8Array(),
      },
      (res, length, bits) => {
        expect(res).toBe(BigInt(key))
        flags = bits ?? 0
        bytes = view.payload.slice(0, length)
      },
    )
    return { flags, bytes }
  }
  return {
    stages,
    ready: ready.promise,
    listeners: () => listeners,
    first: (key: number) => send(AuthorityOpcode.STAGE_CONTEXT, key),
    next: (key: number, start: number) => send(AuthorityOpcode.COLLECT_FORK, key, start),
    parked: (key: number) => send(AuthorityOpcode.COLLECT_STAGED, key),
  }
}

const unavailable = { errno: Errno.ESRCH }
const decoded = (part: { flags: number; bytes: Uint8Array }, slots: StageForkSlot[]) =>
  decodeForkPart(part.bytes, part.flags, slots)

test("sparse aliases keep one cut while another stage and exit use the lane", async () => {
  const { env, client, fds } = await largeTable()
  await client.mkdir("/cut")
  await client.chdir("/cut")
  const source = await client.open("source", { create: true, access: "readwrite" })
  expect(source).toBe(0)
  for (let i = 1; i < 1999; i++) fds.dup2(source, i * 2, { cloexec: true })
  fds.dup2(source, LAST, { cloexec: true })
  const expected = fds
    .listEntries()
    .map(({ fd, slotIncarnation, cloexec, grant }) => ({
      fd,
      slotIncarnation,
      cloexec,
      grant,
      description: 1,
      fdflags: 0,
      resource: { kind: "file" as const },
    }))
    .toSorted((a, b) => a.fd - b.fd)
  const other = CHILD + 1
  const calls: number[] = []
  const { kernel, sab } = await env.attachAuthority(async (step) => {
    if (step === "publishing") calls.push(Atomics.load(new Int32Array(sab), WORD_OPCODE))
    if (step !== FORK_PART_DECODED) return
    await kernel.stageContext({ parentContextKey: PARENT, childContextKey: other, sourceFds: [] })
    await kernel.exitProcess(other)
    fds.setStatusFlags(source, STATUS_FLAG_NONBLOCK)
    fds.close(LAST)
    await client.rename("/cut", "/later")
  })
  const result = await kernel.stageContext({ ...forkStage(PARENT, CHILD), forkSnapshot: true })
  expect(result.forkSlots).toEqual(expected)
  expect(result.stagedCwd).toBe("/cut")
  expect(await env.processTable.reconstructCwd(CHILD)).toBe("/later")
  expect(env.processTable.requireProcess(CHILD).fds.require(LAST).ofd.nonBlock).toBe(true)
  expect(calls).toEqual([
    AuthorityOpcode.STAGE_CONTEXT,
    AuthorityOpcode.STAGE_CONTEXT,
    AuthorityOpcode.EXIT_PROCESS,
    AuthorityOpcode.COLLECT_FORK,
  ])
  await kernel.retireStagedContext(CHILD)
})

test("two outstanding copies share one listener and lose only their own remaining slots", async () => {
  const { env, client, fds } = await largeTable()
  const source = await client.open("/file", { create: true, access: "readwrite" })
  fds.setStatusFlags(source, STATUS_FLAG_NONBLOCK)
  for (let fd = 1; fd < RUNTIME_FD_BASE; fd++) fds.dup2(source, fd)
  const owner = attachment(env)
  const other = attachment(env)
  const table = env.processTable
  const second = CHILD + 1
  const slots: StageForkSlot[] = []
  expect(owner.listeners()).toBe(0)
  const initial = await owner.first(CHILD)
  expect(decoded(initial, slots).total).toBe(RUNTIME_FD_BASE)
  expect(slots).toHaveLength(1927)
  expect(initial.flags & ReplyFlagBit.FORK_MORE).toBeTruthy()
  const firstEnd = slots.length
  await owner.first(second)
  expect(owner.listeners()).toBe(1)
  expect(Array.from(owner.stages.ready())).toEqual([])
  await expect(other.next(CHILD, firstEnd)).rejects.toMatchObject(unavailable)
  for (const wrong of [0, firstEnd - 1, firstEnd + 1])
    await expect(owner.next(CHILD, wrong)).rejects.toMatchObject(unavailable)
  await expect(owner.next(CHILD + 10, firstEnd)).rejects.toMatchObject(unavailable)
  await table.retireStagedContext(second)
  await expect(owner.next(second, firstEnd)).rejects.toMatchObject(unavailable)
  expect(owner.listeners()).toBe(1)
  const middle = await owner.next(CHILD, firstEnd)
  decoded(middle, slots)
  expect(slots.length).toBe(3854)
  expect(middle.flags & ReplyFlagBit.FORK_MORE).toBeTruthy()
  await expect(owner.next(CHILD, firstEnd)).rejects.toMatchObject(unavailable)
  const middleEnd = slots.length
  const end = await owner.next(CHILD, middleEnd)
  decoded(end, slots)
  expect(end.flags).toBe(ReplyFlagBit.FORK_SNAPSHOT)
  expect(owner.listeners()).toBe(0)
  await expect(owner.next(CHILD, middleEnd)).rejects.toMatchObject(unavailable)
  expect(slots.map((s) => [s.fd, s.description, s.fdflags])).toEqual(
    Array.from({ length: RUNTIME_FD_BASE }, (_, fd) => [fd, 1, FDFLAG_NONBLOCK]),
  )
  await table.retireStagedContext(CHILD)
  expect(() => owner.stages.saveFork(CHILD, slots, firstEnd)).toThrow(
    expect.objectContaining(unavailable),
  )
  expect(owner.listeners()).toBe(0)
  await owner.first(CHILD + 2)
  owner.stages.close()
  expect(owner.listeners()).toBe(0)
  await expect(owner.next(CHILD + 2, firstEnd)).rejects.toMatchObject(unavailable)
  expect(() => owner.stages.saveFork(CHILD + 2, slots, firstEnd)).toThrow(
    expect.objectContaining(unavailable),
  )
  expect(owner.listeners()).toBe(0)
})

for (const fails of [true, false]) {
  test(`a parked ${fails ? "error" : "success"} and a fork cannot consume each other`, async () => {
    const {
      env,
      image,
      child,
      parent: { client },
    } = await stagedFifo(cleanup)
    const table = env.processTable
    const parent = image.contextKey
    const owner = attachment(env, parent)
    const key = child + 1
    const dir = await client.open("/", { access: "read", directory: true })
    const file = await client.open("/file", { access: "readwrite", create: true })
    const fds = table.requireProcess(parent).fds
    const { base, inheriting } = fds.require(dir).grant
    fds.narrowGrant(dir, base, inheriting, {
      preopen: "x".repeat(LANE_PAYLOAD_BYTES - 10 - 34 - 2),
    })
    const slots: StageForkSlot[] = []
    expect(decoded(await owner.first(key), slots).total).toBe(2)
    expect(slots).toHaveLength(1)
    expect(owner.listeners()).toBe(1)
    const actions = [{ ...open("/p", fails ? "write" : "read"), nonBlock: true }]
    const pending = await owner.stages.start({
      parentContextKey: parent,
      childContextKey: child,
      port: 10,
      actions,
    })
    expect(pending).toMatchObject({ pending: true })
    await owner.ready
    await expect(owner.parked(key)).rejects.toMatchObject(unavailable)
    await expect(owner.next(child, 1)).rejects.toMatchObject(unavailable)
    expect(Array.from(owner.stages.ready())).toEqual([child])
    if (fails) await expect(owner.parked(child)).rejects.toMatchObject({ errno: Errno.ENXIO })
    else await owner.parked(child)
    await table.retireStagedContext(child)
    expect(owner.listeners()).toBe(1)
    decoded(await owner.next(key, 1), slots)
    expect(slots[1]).toMatchObject({ fd: file, slotIncarnation: fds.require(file).slotIncarnation })
    expect(owner.listeners()).toBe(0)
    await table.retireStagedContext(key)
  })
}

for (const delta of [-1, 0, 1, 46]) {
  test(`fork slot ending at payload limit ${delta >= 0 ? "+" : ""}${delta}`, async () => {
    const { env, client, fds } = await largeTable()
    const fd = await client.open("/", { access: "read", directory: true })
    const nameBytes = LANE_PAYLOAD_BYTES - 10 - 34 - 2 + delta
    const name = "/é" + "x".repeat(nameBytes - 3)
    const { base, inheriting } = fds.require(fd).grant
    fds.narrowGrant(fd, base, inheriting, { preopen: name })
    const lane = attachment(env)
    const first = lane.first(CHILD)
    if (delta > 0) {
      await expect(first).rejects.toMatchObject({ errno: Errno.E2BIG })
      expect(env.processTable.getProcess(CHILD)).toBeUndefined()
      return
    }
    const part = await first
    expect(part.bytes.length).toBe(LANE_PAYLOAD_BYTES + delta)
    const slots: StageForkSlot[] = []
    expect(decoded(part, slots).total).toBe(1)
    expect(slots[0]?.grant.preopen).toBe(name)
    await env.processTable.retireStagedContext(CHILD)
  })
}

test("an indivisible second slot fails after a successful prefix and retires the child", async () => {
  const { env, client, fds } = await largeTable()
  await client.open("/file", { access: "readwrite", create: true })
  const fd = await client.open("/", { access: "read", directory: true })
  const { base, inheriting } = fds.require(fd).grant
  fds.narrowGrant(fd, base, inheriting, {
    preopen: "x".repeat(LANE_PAYLOAD_BYTES - 6 - 34 - 2 + 1),
  })
  const calls: number[] = []
  const { kernel, sab } = await env.attachAuthority((step) => {
    if (step === "publishing") calls.push(Atomics.load(new Int32Array(sab), WORD_OPCODE))
  })
  await expect(
    kernel.stageContext({ ...forkStage(PARENT, CHILD), forkSnapshot: true }),
  ).rejects.toMatchObject({ errno: E2BIG })
  expect(calls).toEqual([
    AuthorityOpcode.STAGE_CONTEXT,
    AuthorityOpcode.COLLECT_FORK,
    AuthorityOpcode.RETIRE_CONTEXT,
  ])
  expect(env.processTable.getProcess(CHILD)).toBeUndefined()
})

test("4096 independent opens survive fork with their original grants and no runtime slots", async () => {
  const { env, client, fds } = await largeTable()
  const privateFd = await client.open("/private", {
    access: "readwrite",
    create: true,
    runtime: true,
  })
  expect(privateFd).toBeGreaterThanOrEqual(RUNTIME_FD_BASE)
  for (let fd = 0; fd < RUNTIME_FD_BASE; fd++) {
    const opened = await client.open("/plain", {
      access: "readwrite",
      create: true,
      cloexec: fd < 2000,
    })
    expect(opened).toBe(fd)
  }
  const { kernel } = await env.attachAuthority()
  const { forkSlots } = await kernel.stageContext({
    ...forkStage(PARENT, CHILD),
    forkSnapshot: true,
  })
  const child = env.processTable.requireProcess(CHILD)
  const attached = env.attachGuest(
    child.caller,
    new SharedArrayBuffer(slotTableByteLength(RUNTIME_FD_BASE)),
  )
  expect(attached.client.listSlots()).toHaveLength(RUNTIME_FD_BASE)
  expect(child.fds.get(privateFd)).toBeUndefined()
  expect(new Set(forkSlots!.map((slot) => slot.description)).size).toBe(RUNTIME_FD_BASE)
  expect(forkSlots!.filter((slot) => slot.cloexec)).toHaveLength(2000)
  for (const [fd, slot] of forkSlots!.entries()) {
    const parent = fds.require(fd)
    expect(slot.fd).toBe(fd)
    expect(slot.slotIncarnation).toBe(parent.slotIncarnation)
    expect(slot.grant).toEqual(parent.grant)
    expect(child.fds.require(fd).ofd).toBe(parent.ofd)
  }
  await kernel.retireStagedContext(CHILD)
}, 30000)

for (const delta of [-1, 0, 1]) {
  test(`a UTF-8 preopen and 1926 files end ${delta} bytes past the first part`, async () => {
    const { env, client, fds } = await largeTable()
    const dir = await client.open("/", { access: "read", directory: true })
    const file = await client.open("/file", { access: "readwrite", create: true })
    const count = 1927
    for (let i = 2; i < count; i++) fds.dup2(file, i)
    const nameBytes = LANE_PAYLOAD_BYTES - 10 - 34 * count - 2 + delta
    const name = "/é" + "x".repeat(nameBytes - 3)
    const { base, inheriting } = fds.require(dir).grant
    fds.narrowGrant(dir, base, inheriting, { preopen: name })
    const lane = attachment(env)
    const first = await lane.first(CHILD)
    const slots: StageForkSlot[] = []
    expect(decoded(first, slots).total).toBe(count)
    expect(slots[0]!.grant.preopen).toBe(name)
    if (delta > 0) {
      expect(slots.length).toBe(count - 1)
      decoded(await lane.next(CHILD, slots.length), slots)
    } else expect(first.bytes.length).toBe(LANE_PAYLOAD_BYTES + delta)
    expect(slots.map((slot) => slot.fd)).toEqual(Array.from({ length: count }, (_, i) => i))
    expect(lane.listeners()).toBe(0)
    await env.processTable.retireStagedContext(CHILD)
  })
}
