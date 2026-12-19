import { expect, test } from "bun:test"
import { ProcessErrno } from "../proc/types.js"
import { ExecStaging } from "../browser/process-broker/exec/staging.js"
import { exportExactExecBindings } from "../proc/owner/exact-bindings.js"
import { PipeController } from "../proc/pipes.js"
import { OwnerControlType } from "../proc/owner/message-types.js"
import { createWorkerProcessTransport, type WorkerProcessTransport } from "../proc/worker-client.js"
import {
  createWorkerPipeCodec,
  isWorkerTtyDescriptorToken,
  WorkerPipeBroker,
} from "../proc/worker-pipes.js"
import { NodeKinds } from "../core/node-kinds.js"
import { RIGHT_FD_READ, RIGHT_FD_SEEK, RIGHT_FD_TELL, RIGHT_FD_WRITE } from "../core/rights.js"
import { SyntheticFile, syntheticFileText } from "../core/synthetic-files.js"
import { SyntheticKind } from "../core/synthetic-names.js"
import { ResourceKind } from "../proc/owner/resource-kind.js"
import { RelayLaneOp, type DescribedImage, type OpenResult } from "./fixtures/relay-lane-ops.js"
import { LANES_ROOT, openPath, readText, TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import { withTtyLanes, type TtyLanes } from "./fixtures/tty-lanes.js"

/** An exact exec's page staging over lane A's process, which records each terminal transfer. */
function execStaging(
  lanes: TtyLanes,
  refused: () => number | undefined = () => undefined,
  resolveCells = true,
) {
  const source = createWorkerProcessTransport({ pid: lanes.pid, capacity: 4 })
  source.data = { filesystem: lanes.identity }
  const target: WorkerProcessTransport = {
    ...source,
    generation: source.generation + 1,
    exactDescriptors: true,
    bindings: [],
    resources: [],
  }
  const codec = createWorkerPipeCodec()
  const retained = new Map<number, number>()
  const released: number[] = []
  const pipes = new WorkerPipeBroker()
  const staging = new ExecStaging(
    lanes.sharedFs,
    pipes,
    { discard: () => codec },
    {
      sourceImage: (source) => ({ rootPid: source.pid, key: 0 }),
      async retainTransfer(_source, endpointId) {
        if (endpointId === refused()) throw new Error("owner refused terminal transfer")
        const record = await lanes.retainRecordForExec(endpointId)
        if (record === undefined) throw new Error("owner refused terminal transfer")
        retained.set(endpointId, record.transferId)
        return record
      },
      releaseTransfer(transferId) {
        released.push(transferId)
        lanes.owner.send({
          type: OwnerControlType.TTY_RELEASE_TRANSFER,
          root: LANES_ROOT,
          transferId,
        })
      },
    },
    undefined,
    resolveCells ? lanes.cells : undefined,
  )
  return { source, target, codec, retained, released, pipes, staging }
}

type StagedExec = ReturnType<typeof execStaging>
type StagedPty = ReturnType<TtyLanes["openPty"]>

/** Both terminal ends' successor tokens, each carrying the transfer staging retained for it. */
function terminalTokens(staged: StagedExec, pty: StagedPty, slaveFd = pty.slave) {
  const slave = resourceAt(staged.target, slaveFd)
  const master = resourceAt(staged.target, pty.master)
  if (!isWorkerTtyDescriptorToken(slave) || !isWorkerTtyDescriptorToken(master))
    throw new Error("lost a terminal end")
  const { retained } = staged
  expect(slave).toMatchObject({ endpointId: pty.slaveId, transferId: retained.get(pty.slaveId) })
  expect(master).toMatchObject({ endpointId: pty.masterId, transferId: retained.get(pty.masterId) })
  return { master, slave }
}

/**
 * Once the source's slots closed, which hangs up nothing, the successor adopts both transfers. Its
 * close ends the pair, and staging released each transfer exactly once.
 */
async function adoptTerminal(
  lanes: TtyLanes,
  staged: StagedExec,
  pty: StagedPty,
  tokens: ReturnType<typeof terminalTokens>,
) {
  await lanes.owner.settled()
  expect(lanes.terminals.readSlot(pty.slot).slave.hangup).toBe(false)
  await lanes.endEpoch()
  const successor = await lanes.admitSuccessor([
    tokens.master.transferId!,
    tokens.slave.transferId!,
  ])
  expect(successor.tty.describe(pty.slaveId).endpointId).toBe(pty.slaveId)
  expect(successor.tty.describe(pty.masterId).endpointId).toBe(pty.masterId)
  successor.tty.close(pty.slaveId)
  successor.tty.close(pty.masterId)
  await staged.staging.discard(staged.target)
  const transfers = [pty.masterId, pty.slaveId].map((id) => staged.retained.get(id)!)
  expect(staged.released.toSorted((x, y) => x - y)).toEqual(transfers.toSorted((x, y) => x - y))
  await lanes.owner.settled()
  expect(lanes.terminals.readSlot(pty.slot).live).toBe(false)
}

const NULL_RIGHTS = RIGHT_FD_READ | RIGHT_FD_WRITE
const SYNTHETIC_RIGHTS = RIGHT_FD_READ | RIGHT_FD_SEEK | RIGHT_FD_TELL
const HOSTS = SyntheticFile.HOSTS
/** Lane A's `/` preopen, which the successor keeps as a kernel clone. */
const ROOT_PREOPEN = 3

/** The successor's resource for kernel fd `fd`. */
function resourceAt(target: WorkerProcessTransport, fd: number): unknown {
  const binding = target.bindings.find((candidate) => candidate.fd === fd)
  return binding && target.resources[binding.reference]
}

function referenceOf(target: WorkerProcessTransport, fd: number): number | undefined {
  return target.bindings.find((candidate) => candidate.fd === fd)?.reference
}

async function exerciseLateEnds(lanes: TtyLanes) {
  for (const fd of [0, 1, 2]) expect(lanes.a.call("fd_close", fd)).toBe(0)
  const staged = execStaging(lanes)
  const { source, target, pipes, staging } = staged
  try {
    const reservation = await staging.reserve(target, source, [], () => true)
    // While the executable resolves, the process opens a terminal, /dev/null and /etc/hosts.
    // Lane B, another thread, opens /dev/null and duplicates the slave and the file.
    const pty = lanes.openPty()
    const { master, slave } = pty
    const nullA = openPath(lanes.a, "/dev/null", NULL_RIGHTS)
    const hosts = openPath(lanes.a, `/etc/${HOSTS}`, SYNTHETIC_RIGHTS)
    expect(readText(lanes.a, hosts, 5).errno).toBe(0)
    const nullB = await lanes.b.run<OpenResult>(RelayLaneOp.OPEN, 0, {
      text: "dev/null",
      rights: NULL_RIGHTS,
    })
    expect(nullB.errno).toBe(0)
    const closing = await lanes.b.run<OpenResult>(RelayLaneOp.OPEN, 0, {
      text: "dev/null",
      rights: NULL_RIGHTS,
    })
    expect(await lanes.b.run(RelayLaneOp.CLOEXEC, closing.fd)).toEqual({ errno: 0 })
    const slaveAlias = await lanes.b.run<{ fd: number }>(RelayLaneOp.DUP, slave)
    const hostsAlias = await lanes.b.run<{ fd: number }>(RelayLaneOp.DUP, hosts)
    await reservation.populate()

    const fds = target.bindings.map(({ fd }) => fd)
    expect(fds.toSorted((x, y) => x - y)).toEqual(
      [ROOT_PREOPEN, master, slave, nullA, hosts, nullB.fd, slaveAlias.fd, hostsAlias.fd].toSorted(
        (x, y) => x - y,
      ),
    )
    expect(fds).not.toContain(closing.fd)
    // Aliases share one successor description; separate opens do not.
    expect(referenceOf(target, slaveAlias.fd)).toBe(referenceOf(target, slave))
    expect(referenceOf(target, hostsAlias.fd)).toBe(referenceOf(target, hosts))
    expect(referenceOf(target, nullB.fd)).not.toBe(referenceOf(target, nullA))
    expect(new Set(target.bindings.map(({ reference }) => reference)).size).toBe(6)
    expect(resourceAt(target, nullA)).toEqual({ kind: SyntheticKind.NULL_DEVICE, fdflags: 0 })
    expect(resourceAt(target, nullB.fd)).toEqual({ kind: SyntheticKind.NULL_DEVICE, fdflags: 0 })
    // The successor reads /etc/hosts at the offset the process left, in the cell lane A posted.
    const file = resourceAt(target, hosts) as { offset: SharedArrayBuffer }
    const posted = lanes.postedCells.at(-1)
    expect(file).toMatchObject({
      kind: ResourceKind.SYNTHETIC_FILE,
      file: HOSTS,
      text: syntheticFileText(HOSTS, lanes.a.fs.machineId),
      fdflags: 0,
    })
    expect(file.offset).toBe((await lanes.cells.cell(posted!, lanes.identity.contextKey))!)
    // Each terminal end carries its own transfer, so the old slots' close hangs up nothing.
    const tokens = terminalTokens(staged, pty)
    for (const fd of [slaveAlias.fd, hostsAlias.fd, nullB.fd, closing.fd])
      expect(await lanes.b.run(RelayLaneOp.CLOSE, fd)).toMatchObject({ errno: 0 })
    for (const fd of [master, slave, nullA, hosts]) expect(lanes.a.call("fd_close", fd)).toBe(0)
    await adoptTerminal(lanes, staged, pty, tokens)
  } finally {
    await staging.discard(target)
    pipes.dispose()
  }
}

/**
 * A secondary thread's exec: stopping its siblings retires the former main's owner image before the
 * snapshot. The epoch's terminal holds outlive it until the caller's own image retires, so a
 * terminal opened while the executable resolved still transfers, and every hold ends once.
 */
async function exerciseFormerMainRetired(lanes: TtyLanes, commits: boolean) {
  for (const fd of [0, 1, 2]) expect(lanes.a.call("fd_close", fd)).toBe(0)
  const { source, target, retained, released, pipes, staging } = execStaging(lanes)
  try {
    const reservation = await staging.reserve(target, source, [], () => true)
    const { master, slave, slot, masterId, slaveId } = lanes.openPty()
    await lanes.retireMain()
    expect(lanes.terminals.readSlot(slot).live).toBe(true)
    expect(lanes.terminals.readSlot(slot).slave.hangup).toBe(false)
    await reservation.populate()
    const masterToken = resourceAt(target, master)
    const slaveToken = resourceAt(target, slave)
    if (!isWorkerTtyDescriptorToken(slaveToken) || !isWorkerTtyDescriptorToken(masterToken))
      throw new Error("lost a terminal end")
    expect(masterToken.transferId).toBe(retained.get(masterId))
    expect(slaveToken.transferId).toBe(retained.get(slaveId))
    // The predecessor's context retirement closes its slots; the caller's image ends the epoch.
    for (const fd of [master, slave])
      expect(await lanes.b.run(RelayLaneOp.CLOSE, fd)).toMatchObject({ errno: 0 })
    // B gave both holds back to the owner itself, so the kernel hands the page none.
    expect(lanes.releasedTerminals).toEqual([])
    if (!commits) await staging.discard(target)
    await lanes.endEpoch()
    expect(lanes.terminals.readSlot(slot).live).toBe(commits)
    if (commits) {
      const successor = await lanes.admitSuccessor([
        masterToken.transferId!,
        slaveToken.transferId!,
      ])
      expect(successor.tty.describe(slaveId).endpointId).toBe(slaveId)
      expect(successor.tty.describe(masterId).endpointId).toBe(masterId)
      expect(lanes.terminals.readSlot(slot).slave.hangup).toBe(false)
      successor.tty.close(slaveId)
      successor.tty.close(masterId)
      await staging.discard(target)
    }
    await staging.discard(target)
    expect(released.toSorted((x, y) => x - y)).toEqual(
      [retained.get(masterId)!, retained.get(slaveId)!].toSorted((x, y) => x - y),
    )
    await lanes.owner.settled()
    expect(lanes.terminals.readSlot(slot).live).toBe(false)
    expect(lanes.owner.faults).toEqual([])
  } finally {
    await staging.discard(target)
    await lanes.endEpoch()
    pipes.dispose()
  }
}

async function exerciseRefusedTransfer(lanes: TtyLanes) {
  for (const fd of [0, 1, 2]) expect(lanes.a.call("fd_close", fd)).toBe(0)
  let refuse: number | undefined
  const { source, target, retained, released, pipes, staging } = execStaging(lanes, () => refuse)
  try {
    const reservation = await staging.reserve(target, source, [], () => true)
    const pty = lanes.openPty()
    // The master's transfer is retained first, in descriptor order, and the slave's is refused.
    expect(pty.master).toBeLessThan(pty.slave)
    refuse = pty.slaveId
    // Lane B, another thread, duplicates the slave in the same window.
    const alias = await lanes.b.run<{ fd: number }>(RelayLaneOp.DUP, pty.slave)
    expect(alias.fd).toBeGreaterThan(pty.slave)
    // A plain await: Bun's `expect().rejects` here can stall the kernel's populate reply.
    const refusal = await reservation.populate().then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(String(refusal)).toContain("owner refused terminal transfer")
    expect(target.bindings).toEqual([])
    await staging.discard(target)
    await staging.discard(target)
    expect(released).toEqual([retained.get(pty.masterId)!])
  } finally {
    await staging.discard(target)
    pipes.dispose()
  }
}

test(
  "an advertised terminal flags cell requires a resolver",
  () =>
    withTtyLanes(async (lanes) => {
      const { source, target, staging, pipes, retained, released } = execStaging(
        lanes,
        undefined,
        false,
      )
      try {
        for (const fd of [0, 1, 2]) expect(lanes.a.call("fd_close", fd)).toBe(0)
        const reservation = await staging.reserve(target, source, [], () => true)
        const { masterId } = lanes.openPty()
        const error = await reservation.populate().catch((cause: unknown) => cause)
        expect(error).toMatchObject({ errno: ProcessErrno.NOTSUP })
        await staging.discard(target)
        expect(released).toEqual([retained.get(masterId)!])
      } finally {
        await staging.discard(target)
        pipes.dispose()
      }
    }),
  TEST_CAP_MS,
)

async function exerciseTransfer(lanes: TtyLanes) {
  // Leave only the two terminals as page streams in this exact table.
  for (const fd of [0, 1, 2]) expect(lanes.a.call("fd_close", fd)).toBe(0)
  const { master, slave, slot, masterId, slaveId } = lanes.openPty()
  const source = createWorkerProcessTransport({ pid: lanes.pid, capacity: 4 })
  source.data = { filesystem: lanes.identity }
  const target: WorkerProcessTransport = {
    ...source,
    generation: source.generation + 1,
    exactDescriptors: true,
    bindings: [],
    resources: [],
  }
  const codec = createWorkerPipeCodec()
  const described: unknown[] = []
  const entries = [master, slave].map((fd) => ({
    fd,
    descriptor: lanes.a.wasi.descriptors.get(fd)!,
  }))
  exportExactExecBindings(
    lanes.a.wasi.descriptors,
    entries,
    codec,
    lanes.pid,
    target.bindings,
    described,
  )
  const retained = new Map<number, number>()
  const released: number[] = []
  const pipes = new WorkerPipeBroker()
  const staging = new ExecStaging(
    lanes.sharedFs,
    pipes,
    { discard: () => codec },
    {
      sourceImage: (source) => ({ rootPid: source.pid, key: 0 }),
      async retainTransfer(_source, endpointId) {
        const endpoint = lanes.tty.describe(endpointId)
        const transferId = await lanes.retainForExec(endpointId)
        if (transferId === undefined) throw new Error("owner refused terminal transfer")
        retained.set(endpointId, transferId)
        return { ...endpoint, transferId }
      },
      releaseTransfer(transferId) {
        released.push(transferId)
        lanes.owner.send({
          type: OwnerControlType.TTY_RELEASE_TRANSFER,
          root: LANES_ROOT,
          transferId,
        })
      },
    },
    undefined,
    lanes.cells,
  )
  try {
    const reservation = await staging.reserve(target, source, described, () => true)
    // The snapshot decides which ends the successor keeps, so reserving transfers none.
    expect(retained.size).toBe(0)
    const alias = await lanes.b.run<{ fd: number }>(RelayLaneOp.DUP, slave)
    expect(await lanes.b.run(RelayLaneOp.CLOSE, master)).toMatchObject({ errno: 0 })
    // The master's last close ends it before it returns, as it would with no exec staged.
    expect(lanes.terminals.readSlot(slot).slave.hangup).toBe(true)
    expect(lanes.releasedTerminals).toEqual([])
    await reservation.populate()
    await lanes.owner.settled()
    expect(retained.has(masterId)).toBe(false)
    expect(released).toEqual([])
    const bindings = target.bindings.filter(({ fd }) => fd === slave || fd === alias.fd)
    expect(bindings).toHaveLength(2)
    expect(bindings[0]!.reference).toBe(bindings[1]!.reference)
    const surviving = target.resources[bindings[0]!.reference]
    if (!isWorkerTtyDescriptorToken(surviving)) throw new Error("lost surviving slave")
    expect(surviving.transferId).toBe(retained.get(slaveId))
    await lanes.endEpoch()
    const successor = await lanes.admitSuccessor([surviving.transferId!])
    expect(successor.tty.describe(slaveId).endpointId).toBe(slaveId)
    successor.tty.close(slaveId)
    await staging.discard(target)
    expect(released).toEqual([retained.get(slaveId)!])
    await lanes.owner.settled()
    expect(lanes.terminals.readSlot(slot).live).toBe(false)
  } finally {
    await staging.discard(target)
    pipes.dispose()
  }
}

test(
  "exact exec never transfers a PTY end dropped before its snapshot and carries both surviving aliases",
  () => withTtyLanes(exerciseTransfer),
  TEST_CAP_MS,
)

test(
  "exact exec gives the successor a terminal, null device and /etc file opened during lookup",
  () => withTtyLanes(exerciseLateEnds),
  TEST_CAP_MS,
)

test(
  "a refused late terminal transfer at populate releases each earlier transfer once",
  () => withTtyLanes(exerciseRefusedTransfer),
  TEST_CAP_MS,
)

test(
  "a secondary's exec transfers a terminal opened during lookup after the former main retires",
  () => withTtyLanes((lanes) => exerciseFormerMainRetired(lanes, true)),
  TEST_CAP_MS,
)

test(
  "a failed secondary exec releases the epoch's terminal holds and transfers once",
  () => withTtyLanes((lanes) => exerciseFormerMainRetired(lanes, false)),
  TEST_CAP_MS,
)

/** No slot of lane A's table has this number. */
const CLOSED_FD = 40

/** Lane A described a pipe end, and another thread closed it before the page took its own hold. */
async function exerciseClosedPipe(lanes: TtyLanes) {
  for (const fd of [0, 1, 2]) expect(lanes.a.call("fd_close", fd)).toBe(0)
  const { source, target, pipes, staging } = execStaging(lanes)
  const controller = new PipeController({ relay: "manual" })
  const end = controller.retain(lanes.pid, "write")
  target.bindings.push({
    fd: CLOSED_FD,
    reference: 0,
    rightsBase: RIGHT_FD_WRITE,
    rightsInheriting: 0n,
    sourceSlot: { fd: CLOSED_FD, incarnation: 1 },
  })
  const described = [{ kind: NodeKinds.PIPE, endpoint: end.handle() }]
  try {
    end.close()
    const reservation = await staging.reserve(target, source, described, () => true)
    await reservation.populate()
    expect(target.bindings.map(({ fd }) => fd)).toEqual([ROOT_PREOPEN])
    expect(target.resources).toHaveLength(1)
  } finally {
    await staging.discard(target)
    controller.dispose()
    pipes.dispose()
  }
}

test(
  "exact exec leaves out a pipe end that another thread closed after the list",
  () => withTtyLanes(exerciseClosedPipe),
  TEST_CAP_MS,
)

/**
 * Lane A exported its descriptors, then another thread changed their slots before the reservation:
 * a fresh /dev/null took the slave's first number and the master's alias became close-on-exec. An
 * exported stream follows only the slot it came from, so the successor gets each slot's actual
 * description, and the slave's surviving alias still carries the slave.
 */
async function exerciseReplacedStreams(lanes: TtyLanes) {
  for (const fd of [0, 1, 2]) expect(lanes.a.call("fd_close", fd)).toBe(0)
  const staged = execStaging(lanes)
  const { source, target, codec, released, pipes, staging } = staged
  const table = lanes.a.wasi.descriptors
  const pty = lanes.openPty()
  const { master, slave } = pty
  const slaveAlias = table.dup(slave)
  const masterAlias = table.dup(master)
  const exported = [master, masterAlias, slave, slaveAlias]
  const described: unknown[] = []
  const entries = exported.map((fd) => ({ fd, descriptor: table.get(fd)! }))
  exportExactExecBindings(table, entries, codec, lanes.pid, target.bindings, described)
  try {
    const fresh = openPath(lanes.a, "/dev/null", NULL_RIGHTS)
    expect(table.renumber(fresh, slave)).toBe(true)
    expect(table.setCloexec(masterAlias, true)).toBe(0)
    const reservation = await staging.reserve(target, source, described, () => true)
    await reservation.populate()

    const fds = target.bindings.map(({ fd }) => fd).toSorted((x, y) => x - y)
    expect(fds).toEqual([ROOT_PREOPEN, master, slave, slaveAlias].toSorted((x, y) => x - y))
    expect(resourceAt(target, slave)).toEqual({ kind: SyntheticKind.NULL_DEVICE, fdflags: 0 })
    const tokens = terminalTokens(staged, pty, slaveAlias)
    expect(released).toEqual([])

    for (const fd of [master, masterAlias, slave, slaveAlias])
      expect(lanes.a.call("fd_close", fd)).toBe(0)
    await adoptTerminal(lanes, staged, pty, tokens)
  } finally {
    await staging.discard(target)
    pipes.dispose()
  }
}

test(
  "exact exec gives a slot replaced before the reservation its actual description",
  () => withTtyLanes(exerciseReplacedStreams),
  TEST_CAP_MS,
)

/**
 * Lane B, another thread, reaches the terminal and /etc file lane A opened only by relay. Its exact
 * exec exports no token for them: the kernel's snapshot carries both, through the owner's transfer
 * and the cursor lane A posted, as it carries ends opened during lookup.
 */
async function exerciseRelayedExec(lanes: TtyLanes) {
  for (const fd of [0, 1, 2])
    expect(await lanes.b.run(RelayLaneOp.CLOSE, fd)).toMatchObject({ errno: 0 })
  const staged = execStaging(lanes)
  const { source, target, pipes, staging } = staged
  const pty = lanes.openPty()
  const { master, slave } = pty
  const hosts = openPath(lanes.a, `/etc/${HOSTS}`, SYNTHETIC_RIGHTS)
  expect(readText(lanes.a, hosts, 5).errno).toBe(0)
  for (const fd of [slave, hosts])
    expect(await lanes.b.run(RelayLaneOp.FDSTAT, fd)).toMatchObject({ errno: 0 })
  const described = await lanes.b.run<DescribedImage>(RelayLaneOp.DESCRIBE_EXEC, 0)
  target.bindings = described.bindings
  try {
    const reservation = await staging.reserve(target, source, described.resources, () => true)
    await reservation.populate()

    const fds = target.bindings.map(({ fd }) => fd).toSorted((x, y) => x - y)
    expect(fds).toEqual([ROOT_PREOPEN, master, slave, hosts].toSorted((x, y) => x - y))
    const posted = lanes.postedCells.at(-1)
    const file = resourceAt(target, hosts) as { offset: SharedArrayBuffer }
    expect(file).toMatchObject({ kind: ResourceKind.SYNTHETIC_FILE, file: HOSTS, fdflags: 0 })
    expect(file.offset).toBe((await lanes.cells.cell(posted!, lanes.identity.contextKey))!)
    const tokens = terminalTokens(staged, pty)

    for (const fd of [master, slave, hosts]) expect(lanes.a.call("fd_close", fd)).toBe(0)
    await adoptTerminal(lanes, staged, pty, tokens)
  } finally {
    await staging.discard(target)
    pipes.dispose()
  }
}

test(
  "an exact exec from a thread that reaches a terminal and /etc file by relay carries both",
  () => withTtyLanes(exerciseRelayedExec),
  TEST_CAP_MS,
)

const LastAlias = { CLOSED: "closed", REPLACED: "replaced" } as const
type LastAlias = (typeof LastAlias)[keyof typeof LastAlias]

/**
 * Lane A exported both terminal ends, then another thread closed the slave's only fd, or moved
 * /dev/null over it, and the owner released the slave before the reservation. The snapshot no
 * longer holds the slave, so the exec transfers only the master and never asks for the slave.
 */
async function exerciseLastAliasReleased(lanes: TtyLanes, change: LastAlias) {
  for (const fd of [0, 1, 2]) expect(lanes.a.call("fd_close", fd)).toBe(0)
  const staged = execStaging(lanes)
  const { source, target, codec, retained, released, pipes, staging } = staged
  const table = lanes.a.wasi.descriptors
  const pty = lanes.openPty()
  const { master, slave } = pty
  const described: unknown[] = []
  const entries = [master, slave].map((fd) => ({ fd, descriptor: table.get(fd)! }))
  exportExactExecBindings(table, entries, codec, lanes.pid, target.bindings, described)
  try {
    const replaced = change === LastAlias.REPLACED
    if (replaced)
      expect(table.renumber(openPath(lanes.a, "/dev/null", NULL_RIGHTS), slave)).toBe(true)
    else expect(lanes.a.call("fd_close", slave)).toBe(0)
    await lanes.owner.settled()
    // The epoch no longer holds the slave, so no transfer of it could succeed.
    expect(await lanes.retainRecordForExec(pty.slaveId)).toBeUndefined()

    const reservation = await staging.reserve(target, source, described, () => true)
    await reservation.populate()
    const fds = target.bindings.map(({ fd }) => fd).toSorted((x, y) => x - y)
    const kept = replaced ? [ROOT_PREOPEN, master, slave] : [ROOT_PREOPEN, master]
    expect(fds).toEqual(kept.toSorted((x, y) => x - y))
    if (replaced)
      expect(resourceAt(target, slave)).toEqual({ kind: SyntheticKind.NULL_DEVICE, fdflags: 0 })
    const masterToken = resourceAt(target, master)
    if (!isWorkerTtyDescriptorToken(masterToken)) throw new Error("lost the master")
    expect(masterToken).toMatchObject({
      endpointId: pty.masterId,
      transferId: retained.get(pty.masterId),
    })
    expect(retained.has(pty.slaveId)).toBe(false)

    for (const fd of replaced ? [master, slave] : [master])
      expect(lanes.a.call("fd_close", fd)).toBe(0)
    await lanes.owner.settled()
    await lanes.endEpoch()
    const successor = await lanes.admitSuccessor([masterToken.transferId!])
    successor.tty.close(pty.masterId)
    await staging.discard(target)
    expect(released).toEqual([retained.get(pty.masterId)!])
    await lanes.owner.settled()
    expect(lanes.terminals.readSlot(pty.slot).live).toBe(false)
  } finally {
    await staging.discard(target)
    pipes.dispose()
  }
}

for (const change of [LastAlias.CLOSED, LastAlias.REPLACED]) {
  test(
    `exact exec transfers no terminal end whose last alias was ${change} before the reservation`,
    () => withTtyLanes((lanes) => exerciseLastAliasReleased(lanes, change)),
    TEST_CAP_MS,
  )
}
