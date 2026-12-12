import { afterEach, expect, test } from "bun:test"
import { LaneKernel } from "../proc/owner/kernel-lane.js"
import { ProcessErrno } from "../proc/types.js"
import { Errno } from "../vfs/errno.js"
import { decodeReadyStages, type AuthorityRequest } from "../vfs/transport/authority-lane.js"
import {
  decodeContextKey,
  encodeContextKey,
  WORD_ARG0_HI,
  WORD_ARG1_LO,
} from "../vfs/transport/lane-layout.js"
import { ROOT_CALLER } from "../vfs/types.js"
import { createKernelEnv, makeLaneSab } from "./helpers/authority-kernel-env.js"

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!()
})

const MAX_KEY = 0x7fff_ffff
const FIRST = ROOT_CALLER.contextKey
const stage = { parentContextKey: FIRST, childContextKey: MAX_KEY }

test("only positive Int32 keys cross the authority lane and the ready list", () => {
  for (const key of [FIRST, MAX_KEY]) expect(decodeContextKey(encodeContextKey(key))).toBe(key)
  for (const key of [0, -1, MAX_KEY + 1, 1.5, NaN, Infinity])
    expect(() => encodeContextKey(key)).toThrow(expect.objectContaining({ errno: Errno.EINVAL }))
  for (const word of [0n, -1n, 0x8000_0000n, 0x1_0000_0001n, 0xffff_ffff_ffff_ffffn])
    expect(() => decodeContextKey(word)).toThrow(expect.objectContaining({ errno: Errno.EINVAL }))
  const bytes = new Uint8Array(16)
  const view = new DataView(bytes.buffer)
  view.setBigUint64(0, 1n, true)
  view.setBigUint64(8, BigInt(MAX_KEY), true)
  expect(decodeReadyStages(bytes)).toEqual([FIRST, MAX_KEY])
  view.setBigUint64(8, 0x1_0000_0001n, true)
  expect(() => decodeReadyStages(bytes)).toThrow()
  expect(() => decodeReadyStages(bytes.subarray(0, 9))).toThrow()
})

test("malformed words never reach a lookup, attach, or retirement", async () => {
  const env = await createKernelEnv()
  cleanup.push(env.dispose)
  env.attachGuest(ROOT_CALLER)
  let corrupt: number | undefined
  const { kernel, sab } = await env.attachAuthority((step) => {
    if (step === "publishing" && corrupt !== undefined)
      Atomics.store(new Int32Array(sab), corrupt, 1)
  })
  const invalid = expect.objectContaining({ errno: ProcessErrno.INVAL })
  corrupt = WORD_ARG0_HI
  await expect(kernel.stageContext(stage)).rejects.toThrow(invalid)
  await expect(kernel.exitProcess(FIRST)).rejects.toThrow(invalid)
  corrupt = WORD_ARG1_LO
  await expect(kernel.fenceContext(MAX_KEY)).rejects.toThrow(invalid)
  expect(env.spawns.calls.lane).toBe(0)
  corrupt = undefined
  const staged = await kernel.stageContext(stage)
  expect(staged.childContextKey).toBe(MAX_KEY)
  await kernel.retireStagedContext(MAX_KEY)
  expect(env.processTable.getProcess(MAX_KEY)).toBeUndefined()
  expect(env.processTable.requireProcess(FIRST).alive).toBe(true)
})

async function corruptAuthority(reply: unknown) {
  const env = await createKernelEnv()
  cleanup.push(env.dispose)
  const parent = env.attachGuest(ROOT_CALLER)
  const laneId = 42
  const sab = makeLaneSab(env.supervisor.ownerEpoch)
  const { view } = env.supervisor.registerAuthorityLane(laneId, sab)
  const seen: AuthorityRequest[] = []
  env.dispatcher.attachAuthorityLane(view, async (request) => {
    seen.push(request)
    const result = await env.spawns.handle(request, laneId)
    if (request.type === "forkEnterChild") return reply
    if (request.type === "stageContext")
      return { childContextKey: reply, preopenFds: [], vfsEntries: [] }
    return result
  })
  const kernel = new LaneKernel(sab, env.supervisor.ownerEpoch)
  cleanup.push(() => kernel.stopped())
  return { env, parent, kernel, seen }
}

for (const reply of [undefined, 2, BigInt(MAX_KEY)]) {
  test(`a stage reply of ${typeof reply} ${reply} cannot select a different target for rollback`, async () => {
    const { env, kernel, seen } = await corruptAuthority(reply)
    const other = env.processTable.createProcess({ contextKey: 2 })
    await expect(kernel.stageContext(stage)).rejects.toThrow()
    expect(seen.at(-1)).toEqual({ type: "retireStagedContext", contextKey: MAX_KEY })
    expect(env.processTable.getProcess(MAX_KEY)).toBeUndefined()
    expect(other.alive).toBe(true)
  })

  test(`a fork reply of ${typeof reply} ${reply} restores the requested child's parent`, async () => {
    const { env, kernel, parent, seen } = await corruptAuthority(reply)
    const binding = env.dispatcher.prepareForkEnter(parent.laneId)
    const slots = env.processTable.requireProcess(FIRST).fds.slotTable
    await expect(kernel.forkEnterChild(parent.laneId, MAX_KEY, 17)).rejects.toThrow()
    expect(seen.at(-1)).toMatchObject({ type: "forkExitChild", childContextKey: MAX_KEY })
    expect(env.dispatcher.prepareForkEnter(parent.laneId)).toEqual(binding)
    expect(env.processTable.getProcess(MAX_KEY)).toBeUndefined()
    expect(env.processTable.requireProcess(FIRST).fds.slotTable).toBe(slots)
  })
}
