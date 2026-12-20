import { afterEach, expect, test } from "bun:test"
import {
  ProcessThreadImages,
  type BuiltThreadImage,
} from "../browser/process-broker/threads/images.js"
import { startWorkerCpuClock, type WorkerCpuClockHooks } from "../browser/worker/cpu-clock.js"
import { controlLoad, controlStore } from "../core/control/cells.js"
import { PARK_LANE_BYTES, ParkLaneWord, PermitState } from "../core/control/park-lane.js"
import { MAX_RUNTIME_THREADS } from "../core/control/thread-limits.js"
import { waitIdDirectory } from "../proc/abi/waitid.js"
import {
  collectDirectoryJob,
  collectDirectoryProcess,
  confirmDirectoryProcess,
  directoryState,
  helpDirectoryJobs,
  reserveDirectoryProcess,
  returnDirectoryProcess,
  type DirectoryHandle,
} from "../proc/directory.js"
import {
  CpuFoldWord,
  directoryLiveTypedThreads,
  directoryRow,
  directoryRowCpuFold,
  directorySecondaryCpuPool,
  PROCESS_CPU_MAIN,
  SigchldFlags,
  SLOT_CPU,
} from "../proc/directory/admission.js"
import { claimArbiterExecing, MAIN_THREAD_ID } from "../proc/directory/arbiter.js"
import {
  cpuHalfWords,
  CpuSlotPhase,
  CpuSlotWord,
  extractCpuGen,
  extractCpuPhase,
  extractCpuSeq,
  findFreeSecondaryCpuSlot,
} from "../proc/directory/cpu-slots.js"
import {
  addSlotCpu,
  bindMainCpuSlot,
  bindSecondaryCpuSlot,
  foldImageCpuSlot,
  processCpuTime,
  readGroupCpuMicros,
  waitedCpuTime,
} from "../proc/directory/cpu-time.js"
import { allocateOwnerRequestArea } from "../proc/owner/lane.js"
import { OwnerControlType, OwnerPageType } from "../proc/owner/message-types.js"
import { imageCharge } from "../proc/owner/procfs.js"
import { serveChildConfirmed } from "../proc/owner/sigchld.js"
import { encodeOwnerThreadExit, encodeOwnerThreadSpawn } from "../proc/owner/thread-codec.js"
import { publishWaitContEvent, publishWaitStopEvent } from "../proc/outcome.js"
import { ExecutableRegistry } from "../proc/registry.js"
import { terminateSignal } from "../proc/signals.js"
import { JobLifetime, ProcessErrno, Signal, WaitIdOptions, WaitIdType } from "../proc/types.js"
import { VfsEngine } from "../vfs/engine.js"
import { ForkExitMode } from "../vfs/kernel/fork-exit-mode.js"
import { FsContextTable } from "../vfs/kernel/process-table.js"
import { ProcfsSource } from "../vfs/kernel/procfs-source.js"
import { ProcfsDriver } from "../vfs/procfs.js"
import { TmpfsDriver } from "../vfs/tmpfs.js"
import { LaneSupervisor, VfsKernelDispatcher } from "../vfs/transport/index.js"
import { ROOT_CALLER } from "../vfs/types.js"
import { chargeTicks, usedTicks } from "./fixtures/cpu-time.js"
import { procRows } from "./fixtures/proc-rows.js"
import { eventually, TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import { makeS2a2OwnerEnv, mountS2a2OwnerService } from "./fixtures/s2a2-harness.js"
import { readAllBytes } from "./support/driver-conformance.js"
import { ownedSupervisor } from "./support/owned-supervisor.js"

const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const close of cleanup.splice(0).toReversed()) await close()
})

const CHILD = 2
const WAIT_USAGE = WaitIdOptions.WNOHANG | WaitIdOptions.WEXITED | WaitIdOptions.WUSAGE
const COMPLETE = 15
const FINAL_US = 150_000
const SHORT_TICKS = 5
const LONG_TICKS = 14
const SHORT_US = 50_000
const LONG_US = 140_000

async function mountedCpuFiles(directory: SharedArrayBuffer, now: () => number, pid = CHILD) {
  const clock = { sinceBoot: now, bootEpochMs: 0 }
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver: new TmpfsDriver({ budget: engine.tmpfsBudget }) })
  const table = new FsContextTable(engine, { clock })
  const supervisor = new LaneSupervisor()
  const dispatcher = new VfsKernelDispatcher(engine, supervisor, { processTable: table })
  cleanup.push(() => dispatcher.close())
  const source = new ProcfsSource(table, undefined, undefined, clock, dispatcher.activity)
  cleanup.push(() => source.clear())
  const caller = { ...ROOT_CALLER, contextKey: pid }
  table.createProcess({ contextKey: pid, task: { taskPid: pid }, caller })
  await source.setDirectory(1, directory)
  const system = { clock, cpus: 2, memoryBytes: 65536, pidMax: 65536, release: "0.0.0" }
  await engine.mount({
    at: "/proc",
    driver: new ProcfsDriver(source, { system }),
    createMountPoint: true,
  })
  const { view } = supervisor.admitLane()
  const lane = new SharedArrayBuffer(PARK_LANE_BYTES)
  Atomics.store(new Int32Array(lane), ParkLaneWord.PERMIT, PermitState.GRANTED)
  const { port1, port2 } = new MessageChannel()
  cleanup.push(
    () => port1.close(),
    () => port2.close(),
  )
  dispatcher.attachLane(view, port1, { caller, park: lane })
  const read = async (path: string, reader = ROOT_CALLER) => {
    const fd = await engine.openPath(path, { access: "read" }, reader)
    try {
      return new TextDecoder().decode(await readAllBytes(fd))
    } finally {
      await fd.close()
    }
  }
  const machine = async () => Number((await read("/proc/stat")).split(/\s+/)[1])
  const sample = async (targetPid = pid) => {
    const line = await read(`/proc/${targetPid}/stat`)
    const fields = line.slice(line.lastIndexOf(")") + 2).split(" ")
    return { state: fields[0], user: Number(fields[11]), machine: await machine() }
  }
  return {
    clock,
    table,
    source,
    dispatcher,
    lane,
    laneId: view.laneId,
    read,
    machine,
    sample,
    detach: () => dispatcher.detachLaneSettled(view.laneId),
  }
}

async function busyChild(hooks?: WorkerCpuClockHooks) {
  let ms = 0
  const now = () => ms
  const { root, image } = makeS2a2OwnerEnv({ capacity: 4 })
  const parent = directoryState(root)
  const reserve = (pid: number) =>
    reserveDirectoryProcess(root, pid, root.pid, parent.job, root.pid, parent.jobSlot)
  const child = reserve(CHILD)
  const state = directoryState(child)
  controlStore(state.context, 0, CHILD)
  const files = await mountedCpuFiles(root.directory, now)
  const { lane, laneId, clock } = files
  const charge = imageCharge(child, clock)
  const worker = startWorkerCpuClock({
    lane,
    laneId,
    process: child,
    secondary: false,
    now,
    boot: clock,
    hooks,
  })
  cleanup.push(() => worker.stop())
  ms = 30
  worker.settle()
  ms = 150
  expect(usedTicks(child).own).toBe(3)
  const kill = () => expect(terminateSignal(state.signals, Signal.SIGKILL)).toBe(true)
  const wait = (options = WAIT_USAGE) =>
    waitIdDirectory(
      root.directory,
      root.pid,
      WaitIdType.P_PID,
      CHILD,
      options,
      () => 1,
      () => {},
    )
  const confirm = () => {
    charge()
    return serveChildConfirmed(image.root, child.slot, child.pid)
  }
  const reuse = async (nextPid = 3) => {
    returnDirectoryProcess(child)
    const next = reserve(nextPid)
    expect(next.slot).toBe(child.slot)
    expect(usedTicks(next).own).toBe(0)
    ms += 1000
    worker.stop()
    charge()
    expect(usedTicks(next).own).toBe(0)
    expect(await files.machine()).toBe(COMPLETE)
    chargeTicks(next, 2)
    expect(await files.machine()).toBe(COMPLETE + 2)
  }
  return {
    files,
    root,
    child,
    state,
    parent,
    image,
    worker,
    setMs: (value: number) => {
      ms = value
    },
    kill,
    charge,
    confirm,
    wait,
    reuse,
  }
}

const live = { state: "R", user: COMPLETE, machine: COMPLETE }
const zombie = { ...live, state: "Z" }

test("SIGKILL preserves the open stretch from outcome through owner confirmation", async () => {
  const { files, kill, confirm, wait } = await busyChild()
  const before = await files.sample()
  kill()
  const selected = await files.sample()
  expect(wait()?.pid).toBe(0)
  expect(confirm().confirmed).toBe(true)
  const final = await files.sample()
  expect([before, selected, final]).toEqual([live, zombie, zombie])
})

test("quiescing the killed image before confirmation cannot discard its last stretch", async () => {
  const { files, kill, confirm, wait } = await busyChild()
  const before = await files.sample()
  kill()
  await files.detach()
  const detached = await files.sample()
  expect(wait()?.pid).toBe(0)
  confirm()
  const final = await files.sample()
  expect([before, detached, final]).toEqual([live, zombie, zombie])
})

for (const retireFirst of [false, true]) {
  test(`SIGKILL credits one consuming wait with retirement first = ${retireFirst}`, async () => {
    const { files, root, kill, charge, confirm, wait, reuse } = await busyChild()
    kill()
    if (retireFirst) charge()
    expect(wait()?.pid).toBe(0)
    expect(confirm().autoReaped).toBe(false)
    if (!retireFirst) charge()
    expect(await files.sample()).toEqual(zombie)
    const usage = { pid: CHILD, status: Signal.SIGKILL, cpuMicros: FINAL_US }
    expect(wait(WAIT_USAGE | WaitIdOptions.WNOWAIT)).toMatchObject(usage)
    expect(usedTicks(root).children).toBe(0)
    expect(wait()).toMatchObject(usage)
    expect(usedTicks(root).children).toBe(COMPLETE)
    expect(wait).toThrow(expect.objectContaining({ errno: ProcessErrno.CHILD }))
    await reuse()
    expect(usedTicks(root).children).toBe(COMPLETE)
  })
}

test("automatic reap keeps the machine charge and gives the parent no wait credit", async () => {
  const { parent, root, kill, confirm, wait, reuse } = await busyChild()
  controlStore(parent.sigchldFlags, 0, SigchldFlags.NOCLDWAIT)
  kill()
  expect(wait()?.pid).toBe(0)
  expect(confirm().autoReaped).toBe(true)
  expect(wait).toThrow(expect.objectContaining({ errno: ProcessErrno.CHILD }))
  await reuse()
  expect(usedTicks(root).children).toBe(0)
})

test("numeric PID reuse rejects a delayed Worker from the earlier incarnation", async () => {
  const { kill, confirm, wait, reuse } = await busyChild()
  kill()
  expect(confirm().confirmed).toBe(true)
  expect(wait()?.pid).toBe(CHILD)
  // Reuse the exact same numeric PID and physical slot; `clearRowWords` advances `gen`.
  await reuse(CHILD)
})

const PauseStage = Object.freeze({
  BEFORE_CAS: "before-cas",
  AFTER_CAS: "after-cas",
} as const)
type PauseStage = (typeof PauseStage)[keyof typeof PauseStage]

async function pauseSettleCounterexample(resumeAtMs: number, stage: PauseStage) {
  let ms = 0
  let parkDelta = 0
  const now = () => {
    const current = ms
    ms += parkDelta
    parkDelta = 0
    return current
  }
  const clock = { sinceBoot: () => ms, bootEpochMs: 0 }
  const { root } = makeS2a2OwnerEnv({ capacity: 2 })
  const parent = directoryState(root)
  const child = reserveDirectoryProcess(root, CHILD, root.pid, parent.job, root.pid, parent.jobSlot)
  const state = directoryState(child)
  controlStore(state.context, 0, CHILD)
  const files = await mountedCpuFiles(root.directory, () => ms)
  const charge = imageCharge(child, clock)
  let armed = false
  let duringPause: { user: number; machine: number } | undefined
  const onPause = () => {
    if (!armed) return
    armed = false
    const nowMicros = BigInt(ms * 1000)
    const totals: number[] = []
    addSlotCpu(root.directory, totals, 1, nowMicros)
    const userMicros = readGroupCpuMicros(
      root.directory,
      child.slot,
      child.pid,
      [{ slot: child.slot, pid: child.pid }],
      nowMicros,
      0n,
    )
    duringPause = {
      user: Math.floor(userMicros / 10_000),
      machine: Math.floor((totals[0] ?? 0) / 10_000),
    }
    expect(terminateSignal(state.signals, Signal.SIGKILL)).toBe(true)
    charge()
  }
  const hooks: WorkerCpuClockHooks =
    stage === PauseStage.BEFORE_CAS ? { beforePublishCas: onPause } : { afterPublishCas: onPause }
  const worker = startWorkerCpuClock({
    lane: files.lane,
    laneId: files.laneId,
    process: child,
    secondary: false,
    now,
    boot: clock,
    hooks,
  })
  cleanup.push(() => worker.stop())
  // Stretch 1: run 30 ms and settle, then park until `resumeAtMs`.
  ms = 30
  worker.settle()
  const { atomicsWait } = await import("../proc/intrinsics/core.js")
  parkDelta = resumeAtMs - 30
  expect(atomicsWait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 0.001)).toBe("timed-out")
  // Stretch 2: run from `resumeAtMs` to 150 ms, then arm pause inside `settle()`.
  ms = 150
  armed = true
  worker.settle()
  // Paused Worker resumed after owner sealed; late work must add 0.
  ms = 250
  worker.settle()
  worker.stop()
  charge()
  const finalSample = await files.sample()
  const finalMicros = processCpuTime(root.directory, child.slot, child.pid)
  return { duringPause, finalSample, finalMicros }
}

for (const stage of [PauseStage.BEFORE_CAS, PauseStage.AFTER_CAS]) {
  test(`paused Worker at ${stage} distinguishes 14 ticks from 5 ticks with zero drops or late pollution`, async () => {
    const runA = await pauseSettleCounterexample(40, stage)
    const runB = await pauseSettleCounterexample(130, stage)
    expect(runA.duringPause).toEqual({ user: LONG_TICKS, machine: LONG_TICKS })
    expect(runB.duringPause).toEqual({ user: SHORT_TICKS, machine: SHORT_TICKS })
    expect(runA.finalMicros).toBe(LONG_US)
    expect(runB.finalMicros).toBe(SHORT_US)
    expect(runA.finalSample).toEqual({ state: "Z", user: LONG_TICKS, machine: LONG_TICKS })
    expect(runB.finalSample).toEqual({ state: "Z", user: SHORT_TICKS, machine: SHORT_TICKS })
  })
}

test("pause between PROCESS_CPU add and SLOT_CPU add prevents torn reads and never disturbs other rows", async () => {
  let ms = 0
  const clock = { sinceBoot: () => ms, bootEpochMs: 0 }
  const { root } = makeS2a2OwnerEnv({ capacity: 4 })
  const parent = directoryState(root)
  const childA = reserveDirectoryProcess(root, 2, root.pid, parent.job, root.pid, parent.jobSlot)
  const childB = reserveDirectoryProcess(root, 3, root.pid, parent.job, root.pid, parent.jobSlot)
  const boundA = bindMainCpuSlot(childA, clock.sinceBoot())
  const boundB = bindMainCpuSlot(childB, clock.sinceBoot())
  const laneA = new SharedArrayBuffer(PARK_LANE_BYTES)
  const laneB = new SharedArrayBuffer(PARK_LANE_BYTES)
  const clockA = startWorkerCpuClock({
    lane: laneA,
    laneId: 1,
    process: childA,
    secondary: false,
    now: () => ms,
    boot: clock,
    boundSlot: boundA,
  })
  const clockB = startWorkerCpuClock({
    lane: laneB,
    laneId: 2,
    process: childB,
    secondary: false,
    now: () => ms,
    boot: clock,
    boundSlot: boundB,
  })
  cleanup.push(
    () => clockA.stop(),
    () => clockB.stop(),
  )
  ms = 150
  clockA.settle()
  clockB.settle()
  let pauseObserved = false
  foldImageCpuSlot(childA, boundA, clock.sinceBoot(), {
    afterProcessCpuAdd: () => {
      pauseObserved = true
      const seqA = Atomics.load(directoryRowCpuFold(root.directory, childA.slot), CpuFoldWord.SEQ)
      const seqB = Atomics.load(directoryRowCpuFold(root.directory, childB.slot), CpuFoldWord.SEQ)
      expect(seqA & 1).toBe(1)
      expect(seqB & 1).toBe(0)
      // Unrelated row B reads cleanly with zero contention while row A is mid-fold.
      expect(processCpuTime(root.directory, childB.slot, childB.pid)).toBe(FINAL_US)
      // Row A never reports a torn double-count (300_000) while rowFoldSeq is odd; fallback reads 150_000.
      expect(processCpuTime(root.directory, childA.slot, childA.pid)).toBeUndefined()
      expect(waitedCpuTime(root.directory, childA.slot, childA.pid)).toBe(FINAL_US)
    },
  })
  expect(pauseObserved).toBe(true)
  expect(Atomics.load(directoryRowCpuFold(root.directory, childA.slot), CpuFoldWord.SEQ) & 1).toBe(
    0,
  )
  expect(processCpuTime(root.directory, childA.slot, childA.pid)).toBe(FINAL_US)
  const totals: number[] = []
  addSlotCpu(root.directory, totals, 1, BigInt(ms * 1000))
  expect(totals[0]).toBe(FINAL_US * 2)
})

test("WSTOPPED|WUSAGE and WCONTINUED|WUSAGE report settled ping-pong totals while alive and unfolded", async () => {
  let ms = 0
  const clock = { sinceBoot: () => ms, bootEpochMs: 0 }
  const { root } = makeS2a2OwnerEnv({ capacity: 2 })
  const parent = directoryState(root)
  const child = reserveDirectoryProcess(root, CHILD, root.pid, parent.job, root.pid, parent.jobSlot)
  const state = directoryState(child)
  const bound = bindMainCpuSlot(child, clock.sinceBoot())
  const lane = new SharedArrayBuffer(PARK_LANE_BYTES)
  const worker = startWorkerCpuClock({
    lane,
    laneId: 1,
    process: child,
    secondary: false,
    now: () => ms,
    boot: clock,
    boundSlot: bound,
  })
  cleanup.push(() => worker.stop())
  const wait = (options: number) =>
    waitIdDirectory(
      root.directory,
      root.pid,
      WaitIdType.P_PID,
      CHILD,
      options,
      () => 1,
      () => {},
    )
  ms = 50
  worker.settle()
  publishWaitStopEvent(state.signals.outcome, Signal.SIGSTOP)
  const stopped = wait(WaitIdOptions.WNOHANG | WaitIdOptions.WSTOPPED | WaitIdOptions.WUSAGE)
  expect(stopped).toMatchObject({ pid: CHILD, status: Signal.SIGSTOP, cpuMicros: 50_000 })
  ms = 80
  worker.settle()
  publishWaitContEvent(state.signals.outcome)
  const continued = wait(WaitIdOptions.WNOHANG | WaitIdOptions.WCONTINUED | WaitIdOptions.WUSAGE)
  expect(continued).toMatchObject({ pid: CHILD, status: Signal.SIGCONT, cpuMicros: 80_000 })
})

test("surviving typed thread is included at leader reap and keeps machine time once on later exit", () => {
  let ms = 0
  const clock = { sinceBoot: () => ms, bootEpochMs: 0 }
  const rows = procRows(1, 1, 4)
  const leader = rows.add(2, 2)
  const typed = rows.thread(leader, 3)
  const leaderBound = bindMainCpuSlot(leader, clock.sinceBoot())
  const typedBound = bindMainCpuSlot(typed, clock.sinceBoot())
  const leaderClock = startWorkerCpuClock({
    lane: new SharedArrayBuffer(PARK_LANE_BYTES),
    laneId: 1,
    process: leader,
    secondary: false,
    now: () => ms,
    boot: clock,
    boundSlot: leaderBound,
  })
  const typedClock = startWorkerCpuClock({
    lane: new SharedArrayBuffer(PARK_LANE_BYTES),
    laneId: 2,
    process: typed,
    secondary: false,
    now: () => ms,
    boot: clock,
    boundSlot: typedBound,
  })
  cleanup.push(
    () => leaderClock.stop(),
    () => typedClock.stop(),
  )
  ms = 20
  typedClock.settle()
  ms = 30
  leaderClock.stop()
  foldImageCpuSlot(leader, leaderBound, clock.sinceBoot())
  rows.exit(leader)
  confirmDirectoryProcess(leader)
  // Surviving typed thread stays alive (`outcome === null`) while parent reaps leader.
  const reaped = waitIdDirectory(
    rows.directory,
    rows.root.pid,
    WaitIdType.P_PID,
    leader.pid,
    WAIT_USAGE,
    () => 1,
    () => {},
  )
  expect(reaped).toMatchObject({ pid: leader.pid, cpuMicros: 50_000 })
  expect(usedTicks(rows.root).children).toBe(5)
  // Later the surviving typed thread finishes 20 ms more (40 ms total) and folds; machine retains 30 + 40 = 70 ms.
  ms = 40
  typedClock.stop()
  foldImageCpuSlot(typed, typedBound, clock.sinceBoot())
  const totals: number[] = []
  addSlotCpu(rows.directory, totals, 1, BigInt(ms * 1000))
  expect(totals[0]).toBe(70_000)
})

test(
  "CONFIRM_PROCESS folds killed typed-thread main and secondary images while leaving surviving typed threads live",
  async () => {
    const env = makeS2a2OwnerEnv({ capacity: 6 })
    const mainPark = new SharedArrayBuffer(PARK_LANE_BYTES)
    const { service, messages } = mountS2a2OwnerService(env, {
      parkLane: mainPark,
      includeTtyTable: true,
    })
    cleanup.push(() => service.stop())
    const parent = directoryState(env.root)
    const leader = reserveDirectoryProcess(
      env.root,
      2,
      env.root.pid,
      parent.job,
      env.root.pid,
      parent.jobSlot,
    )
    const killedTyped = reserveDirectoryProcess(
      leader,
      3,
      leader.pid,
      parent.job,
      env.root.pid,
      parent.jobSlot,
      true,
      JobLifetime.INDEPENDENT,
      "thread",
    )
    const aliveTyped = reserveDirectoryProcess(
      leader,
      4,
      leader.pid,
      parent.job,
      env.root.pid,
      parent.jobSlot,
      true,
      JobLifetime.INDEPENDENT,
      "thread",
    )
    const rootKey = env.image.root.key
    const regMain = (key: number, handle: DirectoryHandle) => {
      const area = allocateOwnerRequestArea()
      service.handle({
        type: OwnerControlType.IMAGE,
        key,
        root: rootKey,
        directory: handle.directory,
        slot: handle.slot,
        pid: handle.pid,
        generation: 1,
        contextKey: handle.pid,
        caller: ROOT_CALLER,
        parkLane: new SharedArrayBuffer(PARK_LANE_BYTES),
        ...area,
      })
      return area
    }
    regMain(10, leader)
    const killedTypedArea = regMain(11, killedTyped)
    regMain(12, aliveTyped)
    // Spawn a shared secondary thread on `killedTyped`.
    const { OwnerRequestLane } = await import("../proc/owner/lane.js")
    const typedGuestLane = new OwnerRequestLane(killedTypedArea, env.doorbell)
    const spawnReq = typedGuestLane.publish(encodeOwnerThreadSpawn(0, true))
    await eventually(
      () =>
        messages.find(
          (message) =>
            message.type === OwnerPageType.THREAD_LAUNCH && message.payload.mainImage === 11,
        ) !== undefined,
      true,
    )
    const launch = messages.find(
      (message) => message.type === OwnerPageType.THREAD_LAUNCH && message.payload.mainImage === 11,
    ) as Extract<(typeof messages)[number], { type: typeof OwnerPageType.THREAD_LAUNCH }>
    const secPark = new SharedArrayBuffer(PARK_LANE_BYTES)
    service.handle({
      type: OwnerControlType.ADMIT_THREAD,
      key: 13,
      mainImage: 11,
      ticket: launch.payload.ticket,
      parkLane: secPark,
      ...allocateOwnerRequestArea(),
    })
    service.handle({ type: OwnerControlType.THREAD_READY, key: 13 })
    await eventually(() => typedGuestLane.result(spawnReq), launch.payload.tid)
    // Seed settled microseconds in leader, killedTyped main, killedTyped secondary, and aliveTyped.
    const seedSettled = (row: BigInt64Array, base: number, micros: bigint) => {
      const ctrl = Atomics.load(row, base + CpuSlotWord.CTRL)
      const half = cpuHalfWords(extractCpuSeq(ctrl) & 1n)
      Atomics.store(row, base + half.settled, micros)
    }
    seedSettled(directoryRow(env.root.directory, leader.slot), PROCESS_CPU_MAIN, 10_000n)
    seedSettled(directoryRow(env.root.directory, killedTyped.slot), PROCESS_CPU_MAIN, 20_000n)
    seedSettled(directoryRow(env.root.directory, aliveTyped.slot), PROCESS_CPU_MAIN, 40_000n)
    seedSettled(directorySecondaryCpuPool(env.root.directory), 0, 30_000n)
    // Kill leader + killedTyped; keep aliveTyped live.
    terminateSignal(directoryState(leader).signals, Signal.SIGKILL)
    terminateSignal(directoryState(killedTyped).signals, Signal.SIGKILL)
    service.handle({
      type: OwnerControlType.CONFIRM_PROCESS,
      id: 99,
      root: rootKey,
      slot: leader.slot,
      pid: leader.pid,
    })
    // Leader main (10k) + killedTyped main (20k) + killedTyped secondary (30k) folded into PROCESS_CPU (60k);
    // aliveTyped (40k) remains LIVE and unfolded!
    expect(
      extractCpuPhase(
        Atomics.load(
          directoryRow(env.root.directory, leader.slot),
          PROCESS_CPU_MAIN + CpuSlotWord.CTRL,
        ),
      ),
    ).toBe(CpuSlotPhase.SEALED)
    expect(
      extractCpuPhase(
        Atomics.load(
          directoryRow(env.root.directory, killedTyped.slot),
          PROCESS_CPU_MAIN + CpuSlotWord.CTRL,
        ),
      ),
    ).toBe(CpuSlotPhase.SEALED)
    expect(
      extractCpuPhase(
        Atomics.load(directorySecondaryCpuPool(env.root.directory), CpuSlotWord.CTRL),
      ),
    ).toBe(CpuSlotPhase.FREE)
    expect(
      extractCpuPhase(
        Atomics.load(
          directoryRow(env.root.directory, aliveTyped.slot),
          PROCESS_CPU_MAIN + CpuSlotWord.CTRL,
        ),
      ),
    ).toBe(CpuSlotPhase.LIVE)
    // processCpuTime includes folded 60k + aliveTyped's settled 40k = 100k.
    expect(processCpuTime(env.root.directory, leader.slot, leader.pid)).toBe(100_000)
  },
  TEST_CAP_MS,
)

test("recycled row slotToken validation rejects foreign CPU time in readGroupCpuMicros and processCpuTime", () => {
  const clock = { sinceBoot: () => 0, bootEpochMs: 0 }
  const rows = procRows(1, 1, 3)
  const leader = rows.add(2, 2)
  const sibling = rows.thread(leader, 3)
  bindMainCpuSlot(leader, clock.sinceBoot())
  const siblingSlot = sibling.slot
  rows.exit(sibling)
  confirmDirectoryProcess(sibling)
  collectDirectoryProcess(sibling)
  returnDirectoryProcess(sibling)
  // Unrelated process 4 reuses `siblingSlot` and settles 90 ms into its main slot.
  const foreign = rows.add(4, 4)
  expect(foreign.slot).toBe(siblingSlot)
  const foreignBound = bindMainCpuSlot(foreign, clock.sinceBoot())
  Atomics.store(foreignBound.words, foreignBound.base + CpuSlotWord.HALF_0_SETTLED, 90_000n)
  // Passing stale `{ slot: siblingSlot, pid: 3 }` must be rejected via `slotToken` validation.
  const staleMicros = readGroupCpuMicros(
    rows.directory,
    leader.slot,
    leader.pid,
    [
      { slot: leader.slot, pid: leader.pid },
      { slot: siblingSlot, pid: 3 },
    ],
    0n,
    0n,
  )
  expect(staleMicros).toBe(0)
  expect(processCpuTime(rows.directory, leader.slot, leader.pid)).toBe(0)
  // Leader slot itself recycled: both readers return 0 / undefined and never read foreign time.
  expect(processCpuTime(rows.directory, foreign.slot, 3)).toBeUndefined()
  expect(
    readGroupCpuMicros(rows.directory, foreign.slot, 3, [{ slot: foreign.slot, pid: 3 }], 0n, 0n),
  ).toBe(0)
})

test("LIVE_TYPED_THREADS increments on publication and decrements once on both finishCollectionStep and finishDirectoryJob", () => {
  const rows = procRows(1, 1, 6)
  const typedCount = () => Atomics.load(directoryLiveTypedThreads(rows.directory), 0)
  expect(typedCount()).toBe(0)
  // Path 1: finishCollectionStep (`collectDirectoryProcess`).
  const t1 = rows.thread(rows.root, 2)
  expect(typedCount()).toBe(1)
  rows.exit(t1)
  confirmDirectoryProcess(t1)
  collectDirectoryProcess(t1)
  expect(typedCount()).toBe(0)
  // Path 2: finishDirectoryJob (`collectDirectoryJob` / `helpDirectoryJobs`).
  const t2 = reserveDirectoryProcess(
    rows.root,
    3,
    rows.root.pid,
    30,
    rows.root.pid,
    undefined,
    true,
    JobLifetime.INDEPENDENT,
    "thread",
  )
  expect(typedCount()).toBe(1)
  const t2State = directoryState(t2)
  rows.exit(t2)
  confirmDirectoryProcess(t2)
  collectDirectoryJob(rows.directory, t2State.jobSlot, t2State.job)
  helpDirectoryJobs(rows.directory)
  expect(typedCount()).toBe(0)
})

test(
  "secondary pool exhaustion refuses with -EAGAIN before mutating threadIds and recovers after thread_exit",
  async () => {
    const env = makeS2a2OwnerEnv({ capacity: 4 })
    const mainPark = new SharedArrayBuffer(PARK_LANE_BYTES)
    const { service, messages } = mountS2a2OwnerService(env, {
      parkLane: mainPark,
      includeTtyTable: true,
    })
    cleanup.push(() => service.stop())
    // Occupy all 64 secondary CPU pool slots except none.
    const clock = { sinceBoot: () => 0, bootEpochMs: 0 }
    const heldSlots = Array.from({ length: MAX_RUNTIME_THREADS }, (_, index) =>
      bindSecondaryCpuSlot(env.root, env.root.pid, 50_000 + index, index, clock.sinceBoot()),
    )
    expect(findFreeSecondaryCpuSlot(env.root.directory)).toBeUndefined()
    // Ask ProcessOwnerService to spawn a thread; ADMIT_THREAD must fail cleanly with -EAGAIN.
    const spawn1 = env.guestLane.publish(encodeOwnerThreadSpawn(0, true))
    await eventually(
      () => messages.some((message) => message.type === OwnerPageType.THREAD_LAUNCH),
      true,
    )
    const launch1 = messages.find(
      (message) => message.type === OwnerPageType.THREAD_LAUNCH,
    ) as Extract<(typeof messages)[number], { type: typeof OwnerPageType.THREAD_LAUNCH }>
    const refusedPark = new SharedArrayBuffer(PARK_LANE_BYTES)
    service.handle({
      type: OwnerControlType.ADMIT_THREAD,
      key: 20,
      mainImage: launch1.payload.mainImage,
      ticket: launch1.payload.ticket,
      parkLane: refusedPark,
      ...allocateOwnerRequestArea(),
    })
    expect(Atomics.load(new Int32Array(refusedPark), ParkLaneWord.PERMIT)).toBe(PermitState.REVOKED)
    await eventually(() => env.guestLane.result(spawn1), -ProcessErrno.AGAIN)
    // Verify row.threadIds was never mutated by the refused ADMIT_THREAD.
    const rootState = directoryState(env.root)
    expect(controlLoad(rootState.threadIds, 0)).toBe(0)
    // Free one slot, admit a real secondary, then free it via THREAD_EXIT so another succeeds.
    foldImageCpuSlot(env.root, heldSlots[0]!, clock.sinceBoot())
    const spawn2 = env.guestLane.publish(encodeOwnerThreadSpawn(0, true))
    await eventually(
      () => messages.filter((message) => message.type === OwnerPageType.THREAD_LAUNCH).length,
      2,
    )
    const launch2 = messages.filter(
      (message) => message.type === OwnerPageType.THREAD_LAUNCH,
    )[1] as Extract<(typeof messages)[number], { type: typeof OwnerPageType.THREAD_LAUNCH }>
    const okPark = new SharedArrayBuffer(PARK_LANE_BYTES)
    const okArea = allocateOwnerRequestArea()
    service.handle({
      type: OwnerControlType.ADMIT_THREAD,
      key: 21,
      mainImage: launch2.payload.mainImage,
      ticket: launch2.payload.ticket,
      parkLane: okPark,
      ...okArea,
    })
    service.handle({ type: OwnerControlType.THREAD_READY, key: 21 })
    await eventually(() => env.guestLane.result(spawn2), launch2.payload.tid)
    expect(findFreeSecondaryCpuSlot(env.root.directory)).toBeUndefined()
    // Announce thread_exit: frees the secondary CPU slot in the same owner turn!
    const { OwnerRequestLane } = await import("../proc/owner/lane.js")
    const threadGuest = new OwnerRequestLane(okArea, env.doorbell)
    const exitReq = threadGuest.publish(encodeOwnerThreadExit())
    await eventually(() => threadGuest.result(exitReq), 0)
    expect(findFreeSecondaryCpuSlot(env.root.directory)).toBe(0)
  },
  TEST_CAP_MS,
)

test("ProcessThreadImages defers #running release across build()-throw abort until ownerRetire settles", async () => {
  const ownerRetire = Promise.withResolvers<void>()
  const startedTickets: number[] = []
  const failedTickets: number[] = []
  const throwTicket = MAX_RUNTIME_THREADS
  const threads = new ProcessThreadImages(
    {
      build: async (payload, onAbort): Promise<BuiltThreadImage> => {
        if (payload.ticket === throwTicket) {
          onAbort?.(ownerRetire.promise)
          throw new Error("post-admit build failure")
        }
        startedTickets.push(payload.ticket)
        return {
          key: payload.ticket,
          admit() {},
          abort() {},
          started: Promise.resolve(true),
          stopping: Promise.withResolvers<void>().promise,
          stopped: Promise.withResolvers<void>().promise,
          workerExited: Promise.withResolvers<void>().promise,
        }
      },
    },
    {
      threadReady() {},
      threadFailed: (ticket) => failedTickets.push(ticket),
      report() {},
    },
  )
  const makePayload = (ticket: number) => ({
    ticket,
    mainImage: 1,
    creator: 1,
    pid: 1,
    tid: ticket + 1,
    startArg: 0,
    rooted: true,
  })
  for (let i = 1; i < MAX_RUNTIME_THREADS; i++) threads.launch(makePayload(i))
  // 64th launch throws after ADMIT_THREAD and registers `ownerRetire.promise`.
  threads.launch(makePayload(throwTicket))
  await eventually(() => failedTickets.includes(throwTicket), true)
  // 65th launch arrives while `ownerRetire` is still pending: it must queue, not fail or start early.
  const queuedTicket = MAX_RUNTIME_THREADS + 1
  threads.launch(makePayload(queuedTicket))
  expect(threads.running).toBe(MAX_RUNTIME_THREADS)
  expect(threads.queued).toBe(1)
  expect(startedTickets).not.toContain(queuedTicket)
  expect(failedTickets).not.toContain(queuedTicket)
  // Resolving `ownerRetire` decrements `#running` strictly before `#serveQueue()` launches queuedTicket.
  ownerRetire.resolve()
  await eventually(() => startedTickets.includes(queuedTicket), true)
  expect(threads.running).toBe(MAX_RUNTIME_THREADS)
  expect(threads.queued).toBe(0)
})

test(
  "exec predecessor delayed RETIRE_IMAGE is a no-op and never seals the successor slot",
  async () => {
    const env = makeS2a2OwnerEnv({ capacity: 4 })
    const predPark = new SharedArrayBuffer(PARK_LANE_BYTES)
    const { service } = mountS2a2OwnerService(env, {
      parkLane: predPark,
      includeTtyTable: true,
    })
    cleanup.push(() => service.stop())
    const rootKey = 1
    const predKey = 2
    const row = directoryRow(env.root.directory, env.root.slot)
    const gen1 = extractCpuGen(Atomics.load(row, PROCESS_CPU_MAIN + CpuSlotWord.CTRL))
    const half1 = cpuHalfWords(
      extractCpuSeq(Atomics.load(row, PROCESS_CPU_MAIN + CpuSlotWord.CTRL)) & 1n,
    )
    Atomics.store(row, PROCESS_CPU_MAIN + half1.settled, 50_000n)
    // Commit exec generation 2 and register successor BEFORE predecessor's RETIRE_IMAGE arrives.
    const rootState = directoryState(env.root)
    expect(claimArbiterExecing(rootState.signals.arbiter, MAIN_THREAD_ID)).toBe(true)
    controlStore(rootState.imageAdmission, 0, -1)
    // Predecessor's stop witness arrived, while its RETIRE_IMAGE is delayed past EXEC_COMMIT + successor IMAGE.
    service.handle({
      type: OwnerControlType.IMAGE_STOPPED,
      root: rootKey,
      key: predKey,
      pid: env.root.pid,
      generation: 1,
      logicalPid: env.root.pid,
    })
    service.handle({
      type: OwnerControlType.EXEC_COMMIT,
      id: 1,
      root: rootKey,
      slot: env.root.slot,
      pid: env.root.pid,
      generation: 1,
      contextKey: 2,
      guest: true,
    })
    const succKey = 55
    const succPark = new SharedArrayBuffer(PARK_LANE_BYTES)
    service.handle({
      type: OwnerControlType.IMAGE,
      key: succKey,
      root: rootKey,
      directory: env.root.directory,
      slot: env.root.slot,
      pid: env.root.pid,
      generation: 2,
      contextKey: 2,
      caller: ROOT_CALLER,
      parkLane: succPark,
      ...allocateOwnerRequestArea(),
    })
    const gen2 = extractCpuGen(Atomics.load(row, PROCESS_CPU_MAIN + CpuSlotWord.CTRL))
    expect(gen2).toBe(gen1 + 1n)
    // Predecessor's 50 ms was pre-folded into PROCESS_CPU on successor registration.
    expect(processCpuTime(env.root.directory, env.root.slot, env.root.pid)).toBe(50_000)
    // Successor settles 40 ms into its own LIVE slot.
    let ms = 0
    const succClock = startWorkerCpuClock({
      lane: succPark,
      laneId: 2,
      process: env.root,
      secondary: false,
      now: () => ms,
      boot: { sinceBoot: () => ms, bootEpochMs: 0 },
    })
    cleanup.push(() => succClock.stop())
    ms = 40
    succClock.settle()
    expect(processCpuTime(env.root.directory, env.root.slot, env.root.pid)).toBe(90_000)
    // Delayed RETIRE_IMAGE for predecessor must NOT touch gen2's LIVE slot!
    service.handle({ type: OwnerControlType.RETIRE_IMAGE, key: predKey })
    expect(extractCpuPhase(Atomics.load(row, PROCESS_CPU_MAIN + CpuSlotWord.CTRL))).toBe(
      CpuSlotPhase.LIVE,
    )
    expect(extractCpuGen(Atomics.load(row, PROCESS_CPU_MAIN + CpuSlotWord.CTRL))).toBe(gen2)
    // Successor continues running 10 ms more and retires cleanly -> exact 100 ms.
    ms = 50
    succClock.stop()
    service.handle({ type: OwnerControlType.RETIRE_IMAGE, key: succKey })
    expect(processCpuTime(env.root.directory, env.root.slot, env.root.pid)).toBe(100_000)
  },
  TEST_CAP_MS,
)

test("borrowed Phase 1 fork child reports utime 0 and cutime 0 while parent retains its live CPU", async () => {
  let ms = 0
  const { root } = makeS2a2OwnerEnv({ capacity: 4 })
  const parentState = directoryState(root)
  controlStore(parentState.context, 0, root.pid)
  const files = await mountedCpuFiles(root.directory, () => ms, root.pid)
  const charge = imageCharge(root, files.clock)
  const worker = startWorkerCpuClock({
    lane: files.lane,
    laneId: files.laneId,
    process: root,
    secondary: false,
    now: () => ms,
    boot: files.clock,
  })
  cleanup.push(
    () => worker.stop(),
    () => charge(),
  )
  ms = 150
  const parentCtx = files.table.requireProcess(root.pid)
  const fork = files.table.enterForkChild(root.pid, parentCtx.incarnation, 9, 9, 0)
  files.dispatcher.bindLaneToForkChild(files.laneId, fork)
  cleanup.push(async () => {
    files.dispatcher.rebindLaneFromForkChild(fork.childContextKey)
    await files.table.exitForkChild(fork.childContextKey, ForkExitMode.EXIT)
  })
  const childCtx = files.table.requireProcess(9)
  const childStat = await files.read("/proc/self/stat", childCtx.caller)
  const childFields = childStat.slice(childStat.lastIndexOf(")") + 2).split(" ")
  expect(Number(childFields[11])).toBe(0)
  expect(Number(childFields[13])).toBe(0)
  expect((await files.sample(root.pid)).user).toBe(COMPLETE)
})

test("stuck-odd rowFoldSeq falls back safely in waitedCpuTime and never leaks mapping in setDirectory(root, null)", async () => {
  const rows = procRows(1, 1, 2)
  const child = rows.add(2, 2)
  chargeTicks(child, 7)
  // Simulate an owner fault mid-fold leaving rowFoldSeq odd.
  const fold = directoryRowCpuFold(rows.directory, child.slot)
  Atomics.store(fold, CpuFoldWord.SEQ, 1)
  expect(waitedCpuTime(rows.directory, child.slot, child.pid)).toBe(70_000)
  expect(Atomics.load(directoryRow(rows.directory, child.slot), SLOT_CPU)).toBe(70_000n)
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver: new TmpfsDriver({ budget: engine.tmpfsBudget }) })
  const table = new FsContextTable(engine)
  table.createProcess({ contextKey: 1, task: { taskPid: 1 }, caller: ROOT_CALLER })
  const source = new ProcfsSource(table)
  cleanup.push(() => source.clear())
  await source.setDirectory(1, rows.directory)
  expect(source.listPids()).toContain(1)
  await source.setDirectory(1, null)
  expect(source.listPids()).toEqual([])
  expect(source.cpuTicks(1)).toEqual([7])
})

test(
  "real held supervisor quiescence fence reads monotonically across SIGKILL and VFS detach without deadlock",
  async () => {
    let ms = 0
    const now = () => ms
    const quiesceEntered = Promise.withResolvers<void>()
    const releaseQuiesce = Promise.withResolvers<void>()
    let chargeChild: (() => void) | undefined
    const registry = new ExecutableRegistry()
    registry.register("/bin/spin", {
      module: new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])),
      adapter: "preview1",
    })
    let childPid = 0
    const hosted = ownedSupervisor(
      {
        registry,
        launch: () => ({ terminate: () => {} }),
        quiesce: async (pid) => {
          if (pid !== childPid) return
          quiesceEntered.resolve()
          await releaseQuiesce.promise
          chargeChild?.()
        },
      },
      8,
    )
    cleanup.push(() => {
      releaseQuiesce.resolve()
      hosted.dispose()
    })
    childPid = await hosted.spawn({
      executable: "/bin/spin",
      argv: ["spin"],
      env: {},
      cwd: "/",
      job: 0,
      fds: [],
    })
    await hosted.supervisor.start(childPid)
    const childTransport = hosted.transport(childPid)
    const childHandle: DirectoryHandle = {
      directory: childTransport.directory,
      slot: childTransport.slot,
      pid: childPid,
    }
    const childState = directoryState(childHandle)
    controlStore(childState.context, 0, childPid)
    const files = await mountedCpuFiles(childTransport.directory, now, childPid)
    chargeChild = imageCharge(childHandle, files.clock)
    const worker = startWorkerCpuClock({
      lane: files.lane,
      laneId: files.laneId,
      process: childHandle,
      secondary: false,
      now,
      boot: files.clock,
    })
    cleanup.push(() => worker.stop())
    ms = 30
    worker.settle()
    ms = 150
    expect(await files.sample(childPid)).toEqual(live)
    // Kill through the real supervisor while its quiescence fence is held.
    hosted.supervisor.kill(childPid, Signal.SIGKILL)
    await quiesceEntered.promise
    await files.detach()
    // Fence is held and lane is detached: `/proc` reads without deadlock and preserves 15 ticks!
    expect(controlLoad(childState.confirmed)).toBe(0)
    expect(await files.sample(childPid)).toEqual(zombie)
    releaseQuiesce.resolve()
    await eventually(() => controlLoad(childState.confirmed), 1)
    expect(await files.sample(childPid)).toEqual(zombie)
  },
  TEST_CAP_MS,
)

test("poisoned global Number cannot break ping-pong half flips or guest CPU reads", async () => {
  let ms = 0
  const now = () => ms
  const { root } = makeS2a2OwnerEnv({ capacity: 4 })
  const parent = directoryState(root)
  const child = reserveDirectoryProcess(root, CHILD, root.pid, parent.job, root.pid, parent.jobSlot)
  const files = await mountedCpuFiles(root.directory, now, child.pid)
  const charge = imageCharge(child, files.clock)
  const worker = startWorkerCpuClock({
    lane: files.lane,
    laneId: files.laneId,
    process: child,
    secondary: false,
    now,
    boot: files.clock,
  })
  cleanup.push(() => worker.stop())
  const originalNumber = globalThis.Number
  let firstProcess = 0
  let secondProcess = 0
  try {
    globalThis.Number = (() => 0) as unknown as NumberConstructor
    ms = 40
    worker.settle()
    firstProcess = worker.processTime()
    ms = 90
    worker.settle()
    secondProcess = worker.processTime()
    worker.stop()
  } finally {
    globalThis.Number = originalNumber
  }
  expect(firstProcess).toBe(40_000)
  expect(secondProcess).toBe(90_000)
  charge()
  expect(processCpuTime(root.directory, child.slot, child.pid)).toBe(90_000)
})
