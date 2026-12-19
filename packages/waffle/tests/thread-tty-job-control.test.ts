import { afterEach, expect, test } from "bun:test"
import { controlLoad } from "../core/control/cells.ts"
import { EINTR, EIO } from "../core/control/errno.ts"
import { PARK_LANE_BYTES } from "../core/control/park-lane.ts"
import { diagnosticFrame } from "../proc/owner/tty/codec.js"
import {
  closeStopAdmission,
  initializeBootstrapClaim,
  claimBootstrap,
  enterClaimedReleases,
  leaveClaimedReleases,
} from "../core/control/bootstrap-claim.js"
import {
  SharedSlotTableWriter,
  slotTableByteLength,
  readSharedSlot,
  SlotKind,
} from "../vfs/kernel/slot-table.js"
import { claimOutcome } from "../proc/outcome.js"
import { BootState } from "../proc/directory/boot-state.js"
import { markOwnerFaulted, controlStore } from "../proc/control.ts"
import { directoryState } from "../proc/directory.ts"
import { allocateOwnerRequestArea, OwnerRequestLane } from "../proc/owner/lane.ts"
import { OwnerControlType, OwnerPageType } from "../proc/owner/message-types.ts"
import {
  encodeOwnerKillPid,
  encodeOwnerSetpgid,
  encodeOwnerSignalDisposition,
} from "../proc/owner/request-codec.ts"
import { encodeOwnerThreadKill, encodeOwnerThreadSpawn } from "../proc/owner/thread-codec.ts"
import type { OwnerRoot } from "../proc/owner/spawn.ts"
import { SignalDisposition, takeSignal } from "../proc/signals.ts"
import {
  decodeTtyEndpointReply,
  encodeOwnerTtyIoctl,
  encodeOwnerTtyOpenCtty,
  encodeOwnerTtyOpenPeer,
  encodeOwnerTtyOpenpt,
  encodeOwnerTtyRead,
  encodeOwnerTtyWrite,
  TtyWait,
} from "../proc/tty/endpoint.ts"
import {
  decodeTermios,
  encodeTermios,
  TERMIOS_BYTES,
  TermiosLFlag,
  TtyIoctl,
  TtyOpenFlag,
} from "../proc/tty/table.ts"
import { Signal } from "../proc/types.ts"
import { RuntimeSignalMode } from "../core/control/signal-restart.ts"
import { reserveOwnerChild } from "./owner-harness.ts"
import { ownerWithThreads } from "./fixtures/owner-thread.ts"
import { mountOwnerRoot } from "./fixtures/owner-root.ts"

// A session leader whose terminal is its controlling terminal, with its own group in the
// foreground, and a child in a process group of its own: a background job that is not orphaned,
// since its parent is in another group of the session. The child has a main image and a thread
// image admitted into its epoch. The thread takes no catchable signal, so it counts SIGTTIN and
// SIGTTOU as blocked whatever their dispositions: its background read fails with EIO and its
// background write goes through, as on Linux for a thread that blocks them. The main image's
// handlers run, so its read and write fail with EINTR.

const ROOT_KEY = 1
const LEADER_IMAGE = 1
const MAIN_IMAGE = 2
const THREAD_IMAGE = 3
const WAIT_CAP_MS = 5000
const POLL_MS = 2
const READ_BYTES = 16
const EMPTY = new Uint8Array(0)
const CALLER = { contextKey: 1, uid: 0, gid: 0, umask: 0o022 }

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const run of cleanup.splice(0)) run()
})

async function waitUntil(predicate: () => boolean): Promise<void> {
  const deadline = performance.now() + WAIT_CAP_MS
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error("timed out waiting for the owner")
    await Bun.sleep(POLL_MS)
  }
}

/** A frame's result and reply, once the owner answered it on `lane`. */
async function send(lane: OwnerRequestLane, frame: Uint8Array) {
  const id = lane.publish(frame)
  await waitUntil(() => lane.result(id) !== undefined)
  return { res: lane.result(id)!, payload: lane.reply(id) }
}

/**
 * The owner, the session leader's image, and the child's main and thread images. The thread binds
 * the reservation main's `thread-spawn` holds and reports its start, as a launched thread does.
 */
async function mountOwner() {
  const { doorbell, leader, pages, service } = mountOwnerRoot(
    { key: ROOT_KEY, contextKey: 0 },
    cleanup,
  )
  const writer = new SharedSlotTableWriter(new SharedArrayBuffer(slotTableByteLength(4)))
  const claim = new Int32Array(new SharedArrayBuffer(4))
  initializeBootstrapClaim(claim)
  claimBootstrap({ bootstrapClaim: claim.buffer })
  const diagnostic = {
    slots: writer.cells,
    claimant: new Int32Array(new SharedArrayBuffer(4)),
    fault: new SharedArrayBuffer(4),
    revocations: [new SharedArrayBuffer(4)],
  }
  const register = (key: number, process: typeof leader, parkLane?: SharedArrayBuffer) => {
    const area = allocateOwnerRequestArea()
    service.handle({
      type: OwnerControlType.IMAGE,
      key,
      root: ROOT_KEY,
      directory: process.directory,
      slot: process.slot,
      pid: process.pid,
      generation: controlLoad(directoryState(process).imageAdmission, 0),
      contextKey: CALLER.contextKey,
      caller: CALLER,
      lane: area.lane,
      body: area.body,
      ...(parkLane ? { parkLane, diagnostic } : {}),
    })
    return new OwnerRequestLane(area, doorbell)
  }
  const child = reserveOwnerChild(leader)
  const leaderLane = register(LEADER_IMAGE, leader)
  const main = register(MAIN_IMAGE, child, new SharedArrayBuffer(PARK_LANE_BYTES))
  const launch = () => pages.find((message) => message.type === OwnerPageType.THREAD_LAUNCH)
  const spawn = main.publish(encodeOwnerThreadSpawn(0, true))
  await waitUntil(() => launch() !== undefined)
  const launched = launch()
  if (launched?.type !== OwnerPageType.THREAD_LAUNCH)
    throw new Error("the owner launched no thread")
  const threadArea = allocateOwnerRequestArea()
  service.handle({
    type: OwnerControlType.ADMIT_THREAD,
    key: THREAD_IMAGE,
    mainImage: MAIN_IMAGE,
    claim,
    ticket: launched.payload.ticket,
    lane: threadArea.lane,
    body: threadArea.body,
    parkLane: new SharedArrayBuffer(PARK_LANE_BYTES),
  })
  service.handle({ type: OwnerControlType.THREAD_READY, key: THREAD_IMAGE })
  await waitUntil(() => main.result(spawn) !== undefined)
  expect(main.result(spawn)).toBeGreaterThan(0)
  const thread = new OwnerRequestLane(threadArea, doorbell)
  const root = (service as unknown as { roots: Map<number, OwnerRoot> }).roots.get(ROOT_KEY)!
  return {
    service,
    leader,
    master: 0,
    leaderLane,
    child,
    main,
    thread,
    root,
    diagnostic,
    writer,
    claim,
    tid: main.result(spawn)!,
  }
}

/**
 * The leader opens a pty with TOSTOP set whose slave becomes the session's controlling terminal;
 * the child inherits it, as a spawn in the session does, and moves to a group of its own. Returns
 * the child's `/dev/tty` endpoint.
 */
async function backgroundChildCtty(owner: Awaited<ReturnType<typeof mountOwner>>): Promise<number> {
  const { leader, leaderLane, child, main, root } = owner
  const master = decodeTtyEndpointReply((await send(leaderLane, encodeOwnerTtyOpenpt(0))).payload)
  owner.master = master.endpointId
  const unlock = encodeOwnerTtyIoctl(master.endpointId, TtyIoctl.TIOCSPTLCK, 0, EMPTY)
  expect((await send(leaderLane, unlock)).res).toBe(0)
  const slaveOpen = await send(leaderLane, encodeOwnerTtyOpenPeer(master.endpointId, 0))
  expect(slaveOpen.res).toBe(0)
  const slave = decodeTtyEndpointReply(slaveOpen.payload).endpointId
  const got = await send(leaderLane, encodeOwnerTtyIoctl(slave, TtyIoctl.TCGETS, 0, EMPTY))
  const termios = decodeTermios(got.payload)
  const tostop = new Uint8Array(TERMIOS_BYTES)
  encodeTermios({ ...termios, lflag: termios.lflag | TermiosLFlag.TOSTOP }, tostop)
  const setTermios = encodeOwnerTtyIoctl(slave, TtyIoctl.TCSETS, 0, tostop)
  expect((await send(leaderLane, setTermios)).res).toBe(0)
  const childPid = directoryState(child).processIdentity.pid
  root.ttys.onSpawnProcess(directoryState(leader).processIdentity.pid, childPid, false)
  expect((await send(leaderLane, encodeOwnerSetpgid(childPid, childPid))).res).toBe(0)
  const ctty = await send(main, encodeOwnerTtyOpenCtty(TtyOpenFlag.NOCTTY))
  expect(ctty.res).toBe(0)
  return decodeTtyEndpointReply(ctty.payload).endpointId
}

test("a background thread's terminal read fails with EIO while its process handles SIGTTIN", async () => {
  const owner = await mountOwner()
  const tty = await backgroundChildCtty(owner)
  const signals = directoryState(owner.child).signals
  controlStore(signals.signalState, Signal.SIGTTIN, SignalDisposition.HANDLE)

  // The handler runs on the main image only: the thread counts SIGTTIN as blocked.
  const read = encodeOwnerTtyRead(tty, READ_BYTES, TtyWait.BLOCK)
  expect((await send(owner.thread, read)).res).toBe(-EIO)
  expect(takeSignal(signals.signalState, signals.interrupt)).toBe(0)

  // The main image's read signals its group, and fails with EINTR for the handler.
  expect((await send(owner.main, read)).res).toBe(-EINTR)
  expect(takeSignal(signals.signalState, signals.interrupt)).toBe(Signal.SIGTTIN)
})

test("a background thread's terminal write goes through under TOSTOP while its process handles SIGTTOU", async () => {
  const owner = await mountOwner()
  const tty = await backgroundChildCtty(owner)
  const signals = directoryState(owner.child).signals
  controlStore(signals.signalState, Signal.SIGTTOU, SignalDisposition.HANDLE)

  const write = encodeOwnerTtyWrite(tty, new TextEncoder().encode("x"), TtyWait.BLOCK)
  expect((await send(owner.thread, write)).res).toBe(1)
  expect(takeSignal(signals.signalState, signals.interrupt)).toBe(0)

  expect((await send(owner.main, write)).res).toBe(-EINTR)
  expect(takeSignal(signals.signalState, signals.interrupt)).toBe(Signal.SIGTTOU)
})

test("SIGCONT interrupts the terminal read only of the thread whose handler takes it", async () => {
  const f = await ownerWithThreads(cleanup, 3)
  const root = (f.service as unknown as { roots: Map<number, OwnerRoot> }).roots.get(ROOT_KEY)!
  // The child shares the leader's foreground group, so its reads wait for input.
  const master = decodeTtyEndpointReply((await send(f.leaderLane, encodeOwnerTtyOpenpt(0))).payload)
  const unlock = encodeOwnerTtyIoctl(master.endpointId, TtyIoctl.TIOCSPTLCK, 0, EMPTY)
  expect((await send(f.leaderLane, unlock)).res).toBe(0)
  expect((await send(f.leaderLane, encodeOwnerTtyOpenPeer(master.endpointId, 0))).res).toBe(0)
  const childPid = directoryState(f.child).processIdentity.pid
  root.ttys.onSpawnProcess(directoryState(f.leader).processIdentity.pid, childPid, false)
  const ctty = await send(f.main, encodeOwnerTtyOpenCtty(TtyOpenFlag.NOCTTY))
  expect(ctty.res).toBe(0)
  const tty = decodeTtyEndpointReply(ctty.payload).endpointId
  const handle = encodeOwnerSignalDisposition(Signal.SIGCONT, RuntimeSignalMode.HANDLE)
  expect((await send(f.main, handle)).res).toBe(0)

  const read = encodeOwnerTtyRead(tty, READ_BYTES, TtyWait.BLOCK)
  // The third thread sends; the main image and the first two threads read.
  const [a, b, sender] = f.secondaries.map((thread) => thread.lane)
  const main = { lane: f.main, id: f.main.publish(read) }
  const first = { lane: a!, id: a!.publish(read) }
  const second = { lane: b!, id: b!.publish(read) }
  await waitUntil(() => root.ttys.parkedImageKeysForLogical(childPid).length === 3)
  const waiting = (wait: typeof main) => wait.lane.result(wait.id) === undefined

  // pthread_kill(SIGCONT) wakes only its target: its handler makes the read fail with EINTR.
  expect((await send(sender!, encodeOwnerThreadKill(2, Signal.SIGCONT))).res).toBe(0)
  await waitUntil(() => !waiting(first))
  expect(first.lane.result(first.id)).toBe(-EINTR)
  expect((await send(sender!, encodeOwnerThreadKill(3, 0))).res).toBe(0)
  expect([waiting(main), waiting(second)]).toEqual([true, true])

  // kill(SIGCONT) goes to the process: the main image's handler takes it, and no thread's.
  expect((await send(f.leaderLane, encodeOwnerKillPid(childPid, Signal.SIGCONT))).res).toBe(0)
  await waitUntil(() => !waiting(main))
  expect(main.lane.result(main.id)).toBe(-EINTR)
  expect((await send(sender!, encodeOwnerThreadKill(3, 0))).res).toBe(0)
  expect(waiting(second)).toBe(true)

  // The other thread's read still waits for input, and takes it.
  const line = new TextEncoder().encode("x\n")
  expect(
    (await send(f.leaderLane, encodeOwnerTtyWrite(master.endpointId, line, TtyWait.BLOCK))).res,
  ).toBe(2)
  await waitUntil(() => !waiting(second))
  expect(second.lane.result(second.id)).toBe(2)
})

async function exitingJob(secondary: boolean, ignored = false) {
  const owner = await mountOwner()
  const endpointId = await backgroundChildCtty(owner)
  owner.writer.writeSlot(2, {
    descId: 17,
    slotIncarnation: 5,
    endpointId,
    kind: SlotKind.TTY,
    access: 2,
    cloexec: false,
    datagram: false,
    append: false,
    nonBlock: false,
  })
  const slot = readSharedSlot(owner.writer.cells, 2)!
  const signals = directoryState(owner.child).signals
  controlStore(
    signals.signalState,
    Signal.SIGTTOU,
    ignored ? SignalDisposition.IGNORE : SignalDisposition.HANDLE,
  )
  Atomics.store(owner.diagnostic.claimant, 0, secondary ? owner.tid : 1)
  claimOutcome(signals.outcome, { kind: "exited", code: 1 })
  const data = Uint8Array.of(65)
  return { ...owner, slot, signals, frame: diagnosticFrame(slot, data), data }
}

test("a selected background main cannot bypass TOSTOP or signal its group", async () => {
  const { main, thread, frame, signals, root } = await exitingJob(false)
  expect((await send(main, frame)).res).toBeLessThan(0)
  expect((await send(thread, frame)).res).toBeLessThan(0)
  expect(takeSignal(signals.signalState, signals.interrupt)).toBe(0)
  expect(root.ttys.parkedWaiterCount).toBe(0)
})

test("a suppressed background write requires the exact winning lane, slot and live endpoint", async () => {
  const { main, thread, frame, slot, data, writer, root } = await exitingJob(false, true)
  expect(
    (await send(main, encodeOwnerTtyWrite(slot.endpointId, data, TtyWait.BLOCK))).res,
  ).toBeLessThan(0)
  expect((await send(thread, frame)).res).toBeLessThan(0)
  for (const changed of [
    { endpointId: slot.endpointId + 1 },
    { descId: 8 },
    { generation: 0 },
    { slotIncarnation: 7 },
  ]) {
    expect((await send(main, diagnosticFrame({ ...slot, ...changed }, data))).res).toBeLessThan(0)
  }
  expect((await send(main, frame)).res).toBe(1)
  writer.writeSlot(2, slot)
  expect((await send(main, frame)).res).toBeLessThan(0)
  expect(root.ttys.parkedWaiterCount).toBe(0)
})

for (const loss of ["thread", "context", "owner", "epoch"]) {
  test("a secondary diagnostic stops on loss of " + loss, async () => {
    const { main, thread, frame, child, diagnostic, claim, root } = await exitingJob(true)
    expect((await send(main, frame)).res).toBeLessThan(0)
    expect((await send(thread, frame)).res).toBe(1)
    if (loss === "thread") {
      expect(enterClaimedReleases(claim)).toBe(true)
      closeStopAdmission(claim)
      leaveClaimedReleases(claim)
      expect(enterClaimedReleases(claim)).toBe(false)
    }
    if (loss === "context") Atomics.store(new Int32Array(diagnostic.revocations[0]!), 0, 1)
    if (loss === "owner") markOwnerFaulted(diagnostic.fault)
    if (loss === "epoch") controlStore(directoryState(child).imageAdmission, 0, 0)
    expect((await send(thread, frame)).res).toBeLessThan(0)
    expect(root.ttys.parkedWaiterCount).toBe(0)
  })
}

test("a full boot console refuses without parking and stops admitting on init exit", async () => {
  const { main, root, slot } = await exitingJob(false, true)
  root.bootState = BootState.RUNNING
  const bytes = new Uint8Array(16384).fill(65)
  const frame = diagnosticFrame(slot, bytes)
  let accepted = 0
  let result = 0
  for (let n = 0; n < 64; n++) {
    result = (await send(main, frame)).res
    if (result <= 0) break
    accepted += result
  }
  expect(accepted).toBeGreaterThan(0)
  expect(result).toBe(-6)
  root.bootState = BootState.INIT_EXITED
  const stopped = await send(main, frame)
  expect(stopped.res).toBe(-71)
  expect(root.ttys.parkedWaiterCount).toBe(0)
})

test("the row job stop still denies a selected writer after logical reconciliation", async () => {
  const { main, frame, signals, root } = await exitingJob(false, true)
  controlStore(signals.jobStop!, 0, Signal.SIGSTOP)
  expect((await send(main, frame)).res).toBeLessThan(0)
  expect(root.ttys.parkedWaiterCount).toBe(0)
})

test("a pending background denial survives the actual controlling session detach", async () => {
  const { main, frame, root, child, leader, service } = await exitingJob(false)
  const pid = directoryState(child).processIdentity.pid
  expect(root.ttys.controllingSlotOf(pid)).toBeDefined()
  const pending = main.publish(frame)
  const session = directoryState(leader)
  claimOutcome(session.signals.outcome, { kind: "exited", code: 0 })
  service.handle({
    type: OwnerControlType.TTY_SESSION_LEADER_EXIT,
    root: ROOT_KEY,
    sessionId: session.processIdentity.pid,
  })
  expect(root.ttys.controllingSlotOf(pid)).toBeUndefined()
  await waitUntil(() => main.result(pending) !== undefined)
  expect(main.result(pending)).toBeLessThan(0)
  expect(root.ttys.parkedWaiterCount).toBe(0)
})

test("the owner refuses even a held master as diagnostic stderr", async () => {
  const { root, main, master, slot, data, writer } = await exitingJob(false, true)
  const transfer = root.ttys.retainTransfer(LEADER_IMAGE, master)
  root.ttys.adoptTransfer(MAIN_IMAGE, transfer.transferId)
  writer.writeSlot(2, { ...slot, endpointId: master })
  const current = readSharedSlot(writer.cells, 2)!
  expect((await send(main, diagnosticFrame(current, data))).res).toBe(-EIO)
})
for (const loss of ["hold", "hangup"]) {
  test("the owner refuses a matching diagnostic after " + loss, async () => {
    const { main, root, slot, master, frame } = await exitingJob(false, true)
    if (loss === "hold") root.ttys.closeHold(MAIN_IMAGE, slot.endpointId)
    else root.ttys.closeHold(LEADER_IMAGE, master)
    expect((await send(main, frame)).res).toBeLessThan(0)
    expect(root.ttys.parkedWaiterCount).toBe(0)
  })
}
