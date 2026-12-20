import { afterEach, expect, test } from "bun:test"
import { controlStore } from "../core/control/cells.js"
import { PARK_LANE_BYTES, ParkLaneWord } from "../core/control/park-lane.js"
import { bootClock } from "../core/control/boot-clock.js"
import { clockTicks, startMarkMicros } from "../core/control/clock-ticks.js"
import { waitIdDirectory } from "../proc/abi/waitid.js"
import {
  confirmDirectoryProcess,
  confirmDirectoryProcessWithPolicy,
  type DirectoryHandle,
  directoryState,
  reserveDirectoryProcess,
  returnDirectoryProcess,
} from "../proc/directory.js"
import {
  type BoundCpuSlot,
  cpuHalfWords,
  CpuSlotWord,
  extractCpuSeq,
  locateMainCpuSlot,
  locateSecondaryCpuSlot,
} from "../proc/directory/cpu-slots.js"
import { bindMainCpuSlot } from "../proc/directory/cpu-time.js"
import { captureProcRow, procRowCurrent } from "../proc/directory/procfs-rows.js"
import { allocateOwnerRequestArea } from "../proc/owner/lane.js"
import { OwnerControlType, OwnerPageType } from "../proc/owner/message-types.js"
import { encodeOwnerThreadSpawn } from "../proc/owner/thread-codec.js"
import { claimArbiterExecing, MAIN_THREAD_ID } from "../proc/directory/arbiter.js"
import { serveExecCommit } from "../proc/owner/signals.js"
import { WaitIdOptions, WaitIdType } from "../proc/types.js"
import { VfsEngine } from "../vfs/engine.js"
import { FsContextTable } from "../vfs/kernel/process-table.js"
import { TmpfsDriver } from "../vfs/tmpfs.js"
import { ROOT_CALLER } from "../vfs/types.js"
import { ProcLoad } from "../vfs/kernel/proc-load.js"
import { ProcfsSource } from "../vfs/kernel/procfs-source.js"
import { chargeTicks, usedTicks } from "./fixtures/cpu-time.js"
import { procRows } from "./fixtures/proc-rows.js"
import { eventually, TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import { makeS2a2OwnerEnv, mountS2a2OwnerService } from "./fixtures/s2a2-harness.js"
import { kernelText, mapProcRows, procfsKernelHost } from "./helpers/procfs-kernel.js"

const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const step of cleanup.splice(0).toReversed()) await step()
})

test(
  "the owner charges each retired image's last stretch once",
  async () => {
    const env = makeS2a2OwnerEnv()
    const main = new SharedArrayBuffer(PARK_LANE_BYTES)
    const thread = new SharedArrayBuffer(PARK_LANE_BYTES)
    const { service, messages } = mountS2a2OwnerService(env, {
      parkLane: main,
      includeTtyTable: true,
    })
    cleanup.push(() => service.stop())
    const launch = () => messages.find((message) => message.type === OwnerPageType.THREAD_LAUNCH)
    const spawn = env.guestLane.publish(encodeOwnerThreadSpawn(0, true))
    await eventually(
      () => launch() !== undefined || env.guestLane.result(spawn) !== undefined,
      true,
    )
    const request = launch()
    if (!request) throw new Error("thread spawn did not request an image")
    const { mainImage, ticket, tid } = request.payload
    const threadImage = 3
    service.handle({
      type: OwnerControlType.ADMIT_THREAD,
      key: threadImage,
      mainImage,
      ticket,
      parkLane: thread,
      ...allocateOwnerRequestArea(),
    })
    service.handle({ type: OwnerControlType.THREAD_READY, key: threadImage })
    await eventually(() => env.guestLane.result(spawn), tid)
    const setStart = (slot: BoundCpuSlot, sinceBootMs: number) => {
      const ctrl = Atomics.load(slot.words, slot.base + CpuSlotWord.CTRL)
      const half = cpuHalfWords(Number(extractCpuSeq(ctrl) & 1n))
      Atomics.store(slot.words, slot.base + half.start, startMarkMicros(sinceBootMs))
    }
    const mainSlot = locateMainCpuSlot(env.root.directory, env.root.slot)!
    const threadPublicTid = Atomics.load(new Int32Array(thread), ParkLaneWord.SECONDARY_TASK)
    const threadSlot = locateSecondaryCpuSlot(
      env.root.directory,
      env.root.slot,
      env.root.pid,
      threadPublicTid,
    )!
    const ticks = () => usedTicks(env.root).own!
    setStart(threadSlot, bootClock.sinceBoot())
    await Bun.sleep(60)
    expect(ticks()).toBe(0)
    service.handle({ type: OwnerControlType.RETIRE_IMAGE, key: threadImage })
    const first = ticks()
    expect(first).toBeGreaterThanOrEqual(4)
    // A stopped Worker that still writes a mark is not read again.
    setStart(threadSlot, bootClock.sinceBoot())
    setStart(mainSlot, bootClock.sinceBoot())
    await Bun.sleep(60)
    service.handle({ type: OwnerControlType.RETIRE_IMAGE, key: mainImage })
    const both = ticks()
    expect(both).toBeGreaterThanOrEqual(first + 4)
    service.handle({ type: OwnerControlType.RETIRE_IMAGE, key: threadImage })
    expect(ticks()).toBe(both)
  },
  TEST_CAP_MS,
)

test("typed thread rows charge their logical process even with separate memories", () => {
  const rows = procRows(1, 1)
  const member = rows.thread(rows.root, 2)
  chargeTicks(rows.root, 5)
  chargeTicks(member, 7, rows.root)
  rows.exit(member)
  rows.reap(member)
  expect(usedTicks(rows.root).own).toBe(12)
})

test("a process keeps its time through exec, and a charge does not make a captured row stale", () => {
  const env = makeS2a2OwnerEnv()
  const { root } = env
  const before = captureProcRow(root.directory, root.pid)!
  chargeTicks(root, 5)
  chargeTicks(root, 7)
  expect(procRowCurrent(root.directory, before)).toBe(true)
  expect(usedTicks(root).own).toBe(12)
  const state = directoryState(root)
  expect(claimArbiterExecing(state.signals.arbiter, MAIN_THREAD_ID)).toBe(true)
  controlStore(state.imageAdmission, 0, -1)
  expect(serveExecCommit(env.image.root, root.slot, root.pid, 1, 2, false).ok).toBe(true)
  expect(usedTicks(root).own).toBe(12)
  chargeTicks(root, 3)
  expect(usedTicks(root).own).toBe(15)
})

function waitForExit(
  parent: DirectoryHandle,
  pid: number,
  options: number = WaitIdOptions.WEXITED,
) {
  return waitIdDirectory(
    parent.directory,
    parent.pid,
    WaitIdType.P_PID,
    pid,
    options,
    () => 1,
    () => {},
  )
}

test("only the winning consuming wait joins a zombie and its reaped descendants", () => {
  const rows = procRows(1, 1)
  const child = rows.add(2, 2)
  const state = directoryState(child)
  const grandchild = reserveDirectoryProcess(child, 3, 2, state.job, 1, state.jobSlot)
  const credited = () => usedTicks(rows.root).children
  chargeTicks(child, 31)
  chargeTicks(grandchild, 17)
  rows.exit(grandchild)
  confirmDirectoryProcess(grandchild)
  expect(waitForExit(child, 3)?.pid).toBe(3)
  expect(usedTicks(child).children).toBe(17)
  rows.exit(child)
  confirmDirectoryProcess(child)
  expect(credited()).toBe(0)
  expect(waitForExit(rows.root, 2, WaitIdOptions.WEXITED | WaitIdOptions.WNOWAIT)?.pid).toBe(2)
  expect(credited()).toBe(0)
  expect(waitForExit(rows.root, 2)?.pid).toBe(2)
  expect(credited()).toBe(48)
  expect(() => waitForExit(rows.root, 2)).toThrow()
  expect(credited()).toBe(48)
})

test("automatic reaping and orphan cleanup do not credit another process", () => {
  const rows = procRows(1, 1)
  const ignored = rows.add(2, 2)
  chargeTicks(ignored, 13)
  rows.exit(ignored)
  expect(confirmDirectoryProcessWithPolicy(ignored, { autoReap: true }).autoReaped).toBe(true)
  const parent = rows.add(3, 3)
  const state = directoryState(parent)
  const orphan = reserveDirectoryProcess(parent, 4, 3, state.job, 1, state.jobSlot)
  chargeTicks(parent, 5)
  chargeTicks(orphan, 19)
  rows.exit(parent)
  confirmDirectoryProcess(parent)
  rows.exit(orphan)
  confirmDirectoryProcess(orphan)
  expect(captureProcRow(rows.directory, 4)).toBeUndefined()
  expect(usedTicks(parent).children).toBe(0)
  expect(usedTicks(rows.root).children).toBe(0)
  expect(waitForExit(rows.root, 3)?.pid).toBe(3)
  expect(usedTicks(rows.root).children).toBe(5)
})

test("machine ticks survive reap, slot reuse and root removal while late samples are ignored", async () => {
  const { table } = await procfsKernelHost(cleanup)
  const source = new ProcfsSource(table)
  cleanup.push(() => source.clear())
  const rows = procRows(1, 1, 2)
  await source.setDirectory(1, rows.directory)
  const child = rows.add(2, 2)
  chargeTicks(rows.root, 7)
  chargeTicks(child, 11)
  expect(source.cpuTicks(2)).toEqual([7, 11])
  rows.exit(child)
  rows.reap(child)
  returnDirectoryProcess(child)
  expect(source.cpuTicks(2)).toEqual([7, 11])
  const next = rows.add(3, 3)
  expect(next.slot).toBe(child.slot)
  chargeTicks(child, 60)
  chargeTicks(next, 3)
  expect(usedTicks(next).own).toBe(3)
  expect(usedTicks(child)).toEqual({ own: undefined, children: undefined })
  expect(source.cpuTicks(2)).toEqual([7, 14])
  await source.setDirectory(1, null)
  expect(source.cpuTicks(1)).toEqual([21])
})

test("machine totals include both live and reaped CPU time once, in the same 100 Hz ticks", async () => {
  const { call, table } = await procfsKernelHost(cleanup)
  table.createProcess({ contextKey: 1, task: { taskPid: 1 } })
  table.createProcess({ contextKey: 2, task: { taskPid: 2 } })
  const rows = await mapProcRows(call, 1)
  const text = kernelText(call)
  const taskTimes = async (pid: number) => {
    const line = await text(`/proc/${pid}/stat`)
    return line
      .slice(line.lastIndexOf(")") + 2)
      .split(" ")
      .slice(11, 15)
      .map(Number)
  }
  const checkMachine = async () => {
    const machine = (await text("/proc/stat")).split("\n")
    expect(machine[0]).toStartWith("cpu  118 0 0 ")
    const cpus = machine.filter((line) => /^cpu\d+ /.test(line))
    expect(cpus.reduce((sum, line) => sum + Number(line.split(" ")[1]), 0)).toBe(118)
  }
  const child = rows.add(2, 2)
  chargeTicks(rows.root, clockTicks(1000))
  chargeTicks(child, clockTicks(180))
  expect(await taskTimes(1)).toEqual([100, 0, 0, 0])
  expect(await taskTimes(2)).toEqual([18, 0, 0, 0])
  await checkMachine()
  rows.exit(child)
  confirmDirectoryProcess(child)
  expect(await taskTimes(2)).toEqual([18, 0, 0, 0])
  expect(await taskTimes(1)).toEqual([100, 0, 0, 0])
  await checkMachine()
  expect(waitForExit(rows.root, 2)?.pid).toBe(2)
  expect(await taskTimes(1)).toEqual([100, 0, 18, 0])
  await checkMachine()
})

test("load samples runnable rows once per kernel period and decays while idle", () => {
  let now = 0
  let running = 4
  const load = new ProcLoad({ bootEpochMs: 0, sinceBoot: () => now }, () => running)
  load.start()
  cleanup.push(() => load.stop())
  now = 4999
  expect(load.read()).toBe("0.00 0.00 0.00")
  now = 5000
  expect(load.read()).toBe("0.32 0.07 0.02")
  running = 0
  expect(load.read()).toBe("0.32 0.07 0.02")
  now = 10000
  expect(load.read()).toBe("0.29 0.06 0.02")
  now = 3600_000
  expect(load.read()).toBe("0.00 0.00 0.00")
})

test("/proc/stat counts no running stretch for longer than its process has lived", async () => {
  let now = 1000
  const clock = { sinceBoot: () => now, bootEpochMs: 0 }
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver: new TmpfsDriver({ budget: engine.tmpfsBudget }) })
  const table = new FsContextTable(engine, { clock })
  table.createProcess({
    contextKey: 1,
    task: { taskPid: 1 },
    caller: { ...ROOT_CALLER, contextKey: 1 },
  })
  const unused = () => {
    throw new Error("not sampled")
  }
  // A stretch that began before its process registered, as after the realm's clock stepped back.
  const source = new ProcfsSource(table, undefined, undefined, clock, {
    counts: unused,
    secondary: unused,
    writer: unused,
    taskParked: unused,
  })
  cleanup.push(() => source.clear())
  const rows = procRows(1, 1)
  const slot = bindMainCpuSlot(rows.root, clock.sinceBoot())
  Atomics.store(slot.words, slot.base + CpuSlotWord.HALF_0_START, startMarkMicros(0))
  await source.setDirectory(1, rows.directory)
  now += 500
  expect(source.cpuTicks(1)).toEqual([clockTicks(500)])
})
