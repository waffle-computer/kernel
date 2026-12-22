import { expect, test } from "bun:test"
import { createRuntimeTerminalCodec } from "../browser/runtime-terminals.js"
import { keepDescriptions } from "../browser/worker/sleep/kept-descriptions.js"
import { HiddenWake } from "../browser/worker/sleep/wake.js"
import type { KeptDescription } from "../core/descriptor-adopt.js"
import { descriptorHandle } from "../core/descriptor-binding.js"
import type { OpenDescription } from "../core/descriptors.js"
import { FDFLAG_NONBLOCK } from "../core/fd-flags.js"
import { RIGHT_FD_READ, RIGHT_FD_SEEK, RIGHT_FD_TELL } from "../core/rights.js"
import { SyntheticFile } from "../core/synthetic-files.js"
import { O_CREAT } from "../core/wasi/constants.js"
import { resolveSpawnSources } from "../proc/client/fork.js"
import { directoryState } from "../proc/directory.js"
import { createFilesystemDescriptorCodec } from "../proc/filesystem-codec.js"
import { splitSpawnResources } from "../proc/owner/attachment.js"
import { exportExactSpawnBindings, exportLegacyBindings } from "../proc/owner/exact-bindings.js"
import {
  checkedRequest,
  ContextRelease,
  prepareSpawnResources,
  releasePreparedResources,
  runStagePhase,
  type OwnerImage,
} from "../proc/owner/spawn.js"
import type { TtyController } from "../proc/tty/controller.js"
import { installRelayedTerminals } from "../proc/tty/relayed.js"
import { TtyRole } from "../proc/tty/table.js"
import { JobLifetime, ProcessErrno, type SpawnRequest } from "../proc/types.js"
import type { WorkerDescriptorBinding } from "../proc/worker-client.js"
import { createWorkerPipeCodec } from "../proc/worker-pipes.js"
import { IdentityCounter } from "../vfs/transport/lane-layout.js"
import { continuationBody } from "./fixtures/continuation-owner.js"
import { withForkLane } from "./fixtures/continuation-stage.js"
import { createKernelLane, type KernelLane } from "./fixtures/kernel-lane.js"
import type { LanePty } from "./fixtures/lane-pty.js"
import { fdstatLane, openLane, relayLanePreview1 } from "./fixtures/relay-lane-ops.js"
import { eventually, TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import { makeS2a2OwnerEnv } from "./fixtures/s2a2-harness.js"
import { withTtyLanes, type TtyLanes } from "./fixtures/tty-lanes.js"
import { restoreSource } from "./sleep-worker-fixture.js"

// A process that slept has a new lane, which adopts the slots its last image held. Here that lane
// joins the process while the lane that opened them still runs, so both can export the same table.

/** How a spawn request names the child's descriptors. */
const Form = { LIST: "list", EXACT: "exact table" } as const
type Form = (typeof Form)[keyof typeof Form]

const READ = RIGHT_FD_READ | RIGHT_FD_SEEK | RIGHT_FD_TELL
const FILE = "input"
/** The filesystem codec's token kind. */
const FILESYSTEM_TOKEN = "filesystem"

interface Token {
  readonly kind: string
  readonly endpointId?: number
  readonly fdflags?: SharedArrayBuffer | number
  readonly offset?: SharedArrayBuffer
}

interface Export {
  readonly bindings: WorkerDescriptorBinding[]
  readonly resources: Token[]
}

/** The lane a process wakes on, which kept `kept` of its descriptions. */
async function withWokenLane(
  lanes: TtyLanes,
  kept: readonly KeptDescription[],
  run: (lane: KernelLane) => Promise<void>,
): Promise<void> {
  const lane = createKernelLane(
    { client: lanes.sharedFs.connectSibling(lanes.identity), dispose() {} },
    relayLanePreview1(),
    { sibling: true },
  )
  try {
    lane.wasi.descriptors.restoreDescriptions(kept)
    installRelayedTerminals(lane.wasi.descriptors, lanes.tty)
    ;(await lane.fs.relayedSyntheticFiles())(lane.wasi.descriptors)
    await run(lane)
  } finally {
    lane.dispose()
  }
}

/** What `lane`'s spawn of a child with `fds`, or with its whole table, exports. */
function exportSpawn(lane: KernelLane, form: Form, fds: readonly number[]): Export {
  const { descriptors } = lane.wasi
  const codec = createRuntimeTerminalCodec({
    fallback: createWorkerPipeCodec({ fallback: createFilesystemDescriptorCodec(lane.fs) }),
  })
  if (form === Form.EXACT)
    return exportExactSpawnBindings(descriptors, undefined, codec, 1) as Export
  const request: SpawnRequest = {
    executable: "/bin/sh",
    argv: ["sh"],
    env: {},
    cwd: "/",
    job: 1,
    fds: fds.map((fd) => ({ child: fd, parent: fd })),
  }
  const transport = {
    ...makeS2a2OwnerEnv().root,
    generation: 1,
    bindings: [],
    resources: [],
  }
  const references = new Map<OpenDescription, Map<number | undefined, number>>()
  const sources = resolveSpawnSources(descriptors, request)
  exportLegacyBindings(transport, request, sources, references, codec)
  return transport as unknown as Export
}

const tokenOf = ({ bindings, resources }: Export, fd: number) =>
  resources[bindings.find((binding) => binding.fd === fd)!.reference]!

/** Every export but the root directory's, whose lock cell each lane has its own of. */
const endpoints = ({ resources }: Export) =>
  resources.filter(({ kind }) => kind !== FILESYSTEM_TOKEN)

/** Stage the child `exported` describes, as the owner does, then take it back. */
async function stageAndRelease(lanes: TtyLanes, form: Form, exported: Export): Promise<void> {
  const { resources, launchData } = splitSpawnResources(exported.resources, undefined)
  const body = checkedRequest({
    ...continuationBody,
    exactDescriptors: form === Form.EXACT,
    bindings: exported.bindings,
    resources,
    launchData,
  })
  const env = makeS2a2OwnerEnv({ contextKey: lanes.identity.contextKey })
  const held = new Set<number>()
  // The terminals' own holds are the real owner's to judge; the kernel stages the rest.
  const ttys = {
    checkTransfer() {},
    retainTransfer(_holder: number, endpointId: number) {
      held.add(endpointId)
      return { transferId: endpointId, slot: 0, generation: 1, endpointId, role: TtyRole.MASTER }
    },
    releaseTransfer: (transferId: number) => held.delete(transferId),
  } as unknown as TtyController
  const root = { ...env.image.root, machineId: lanes.a.fs.machineId, ttys }
  const image: OwnerImage = { ...env.image, root }
  await withForkLane(lanes.sharedFs, lanes.identity, async (kernel, { childContextKey }) => {
    const allocator = new Int32Array(root.vfsAllocator)
    Atomics.store(allocator, IdentityCounter.NEXT_CONTEXT, childContextKey)
    const prepared = prepareSpawnResources(
      image,
      root.identities.pid(),
      directoryState(env.root).job,
      JobLifetime.INDEPENDENT,
      "process",
      "/",
      undefined,
      body,
    )
    const report = (error: unknown) => {
      throw error
    }
    const host = { kernel, report }
    try {
      await runStagePhase(image, prepared, undefined, form === Form.EXACT, host, {})
    } finally {
      expect(await releasePreparedResources(prepared, true, ContextRelease.EXIT, host)).toBe(true)
      expect(Array.from(held)).toEqual([])
    }
  })
}

const closed = (lane: KernelLane, fds: readonly number[]) => {
  for (const fd of fds) expect(lane.call("fd_close", fd)).toBe(0)
}

function open(lane: KernelLane, path: string, fdflags = 0, oflags = 0): number {
  const { errno, fd } = openLane(lane, path, { rights: READ, fdflags, oflags })
  expect(errno).toBe(0)
  return fd
}

/** Lanes whose own terminals and files are the whole table: lane A's stdio is host streams. */
const withTable = (run: (lanes: TtyLanes) => Promise<void>) =>
  withTtyLanes(async (lanes) => {
    closed(lanes.a, [0, 1, 2])
    await run(lanes)
    expect(lanes.owner.faults).toEqual([])
  })

/** Both lanes export the same request, down to the shared cells themselves. */
async function exportsAlike(lanes: TtyLanes, form: Form): Promise<void> {
  const pty = lanes.openPty()
  const { descriptors } = lanes.a.wasi
  const alias = descriptors.dup(pty.master)
  const hosts = open(lanes.a, `etc/${SyntheticFile.HOSTS}`)
  const nothing = open(lanes.a, "dev/null", FDFLAG_NONBLOCK)
  expect(lanes.a.call("fd_fdstat_set_flags", pty.master, FDFLAG_NONBLOCK)).toBe(0)
  expect(lanes.a.call("fd_fdstat_set_rights", alias, RIGHT_FD_READ, 0n)).toBe(0)
  const fds = [pty.master, pty.slave, alias, hosts, nothing]
  await withWokenLane(lanes, keepDescriptions(descriptors), async (woken) => {
    const before = exportSpawn(lanes.a, form, fds)
    const after = exportSpawn(woken, form, fds)
    expect(after.bindings).toEqual(before.bindings)
    expect(endpoints(after)).toEqual(endpoints(before))
    expect(tokenOf(after, alias)).toBe(tokenOf(after, pty.master))
    for (const fd of [pty.master, pty.slave])
      expect(tokenOf(after, fd).fdflags).toBe(tokenOf(before, fd).fdflags)
    expect(tokenOf(after, hosts).offset).toBe(tokenOf(before, hosts).offset)
    await stageAndRelease(lanes, form, after)
  })
}

interface Held {
  readonly pty: LanePty
  readonly file: number
}
const openHeld = (lanes: TtyLanes): Held => ({
  pty: lanes.openPty(),
  file: open(lanes.a, FILE, 0, O_CREAT),
})

/** Close and replace a terminal and a file on `lane` between its export and the kernel's copy. */
async function replacedAfterExport(
  lanes: TtyLanes,
  lane: KernelLane,
  form: Form,
  { pty, file }: Held = openHeld(lanes),
): Promise<void> {
  const exported = exportSpawn(lane, form, [pty.master, file])
  const other = lanes.openPty()
  const another = open(lanes.a, FILE)
  const { descriptors } = lane.wasi
  expect(descriptors.renumber(other.master, pty.master)).toBe(true)
  expect(descriptors.renumber(another, file)).toBe(true)
  // The request names the terminal that was closed, and the owner refuses its hold.
  expect(tokenOf(exported, pty.master).endpointId).toBe(pty.masterId)
  await eventually(() => lanes.terminals.readSlot(pty.slot).slave.hangup, true)
  expect(await lanes.retainForExec(pty.masterId)).toBeUndefined()
  expect(await lanes.retainForExec(other.masterId)).toBeNumber()
  // The kernel's copy refuses the file's slot by its incarnation.
  await expect(stageAndRelease(lanes, form, exported)).rejects.toMatchObject({
    errno: ProcessErrno.BADF,
  })
}

async function replacedAfterWake(lanes: TtyLanes, form: Form): Promise<void> {
  const held = openHeld(lanes)
  const kept = keepDescriptions(lanes.a.wasi.descriptors)
  await withWokenLane(lanes, kept, (woken) => replacedAfterExport(lanes, woken, form, held))
}

async function duplicatesShare(lanes: TtyLanes): Promise<void> {
  const pty = lanes.openPty()
  const hungUp = () => lanes.terminals.readSlot(pty.slot).slave.hangup
  const alias = lanes.a.wasi.descriptors.dup(pty.master)
  const hosts = open(lanes.a, `etc/${SyntheticFile.HOSTS}`)
  const first = keepDescriptions(lanes.a.wasi.descriptors)
  await withWokenLane(lanes, first, async (woken) => {
    const { descriptors } = woken.wasi
    expect(descriptors.get(alias)!.description).toBe(descriptors.get(pty.master)!.description)
    expect(woken.call("fd_fdstat_set_flags", alias, FDFLAG_NONBLOCK)).toBe(0)
    for (const lane of [woken, lanes.a])
      expect(fdstatLane(lane, pty.master).fdflags).toBe(FDFLAG_NONBLOCK)
    // Another sleep keeps the same cells.
    const again = new Map(keepDescriptions(descriptors).map(({ id, cell }) => [id, cell]))
    expect(again.size).toBe(first.length)
    for (const { id, cell } of first) expect(again.get(id)).toBe(cell!)
    closed(woken, [pty.master])
    await lanes.owner.settled()
    expect(hungUp()).toBe(false)
    expect(fdstatLane(woken, alias).errno).toBe(0)
    closed(woken, [alias, hosts])
    await eventually(hungUp, true)
  })
}

/** The number the process kept a terminal at holds another one by the time it wakes. */
async function replacedWhileKept(lanes: TtyLanes): Promise<void> {
  const pty = lanes.openPty()
  const { descriptors } = lanes.a.wasi
  const kept = keepDescriptions(descriptors)
  const other = lanes.openPty()
  expect(descriptors.renumber(other.master, pty.master)).toBe(true)
  const refused = expect.objectContaining({ errno: ProcessErrno.NOTSUP })
  await withWokenLane(lanes, kept, async (woken) => {
    expect(() => exportSpawn(woken, Form.LIST, [pty.master])).toThrow(refused)
    expect(() => exportSpawn(woken, Form.EXACT, [])).toThrow(refused)
    expect(exportSpawn(woken, Form.LIST, [pty.slave]).resources).toHaveLength(1)
  })
}

/** A terminal the sleeping image reached only through the kernel stays so, each number by its own. */
async function relayedStaysRelayed(lanes: TtyLanes): Promise<void> {
  const pty = lanes.openPty()
  const read = lanes.a.wasi.descriptors.dup(pty.master)
  let kept: KeptDescription[] = []
  await withWokenLane(lanes, [], async (relayed) => {
    kept = keepDescriptions(relayed.wasi.descriptors)
  })
  expect(kept.map(({ cell }) => cell)).toEqual([undefined, undefined])
  await withWokenLane(lanes, kept, async (woken) => {
    for (const fd of [pty.master, read]) {
      const entry = woken.wasi.descriptors.get(fd)!
      expect(entry.resource).toMatchObject({ kernelHandle: descriptorHandle(entry)! })
    }
  })
}

/** Awake, the process keeps only what its descriptors hold. A later one is new to it. */
async function forgottenOnceAwake(lanes: TtyLanes): Promise<void> {
  const pty = lanes.openPty()
  const source = restoreSource()
  source.snapshot.descriptions = keepDescriptions(lanes.a.wasi.descriptors)
  const attempt = new HiddenWake(source)
  await withWokenLane(lanes, [], async ({ fs, wasi }) => {
    attempt.restoreDescriptions(wasi)
    const inherited = attempt.rebind(fs, wasi)
    expect(new Set(inherited)).toEqual(new Set([pty.master, pty.slave]))
    expect(source.snapshot.descriptions).toBeUndefined()
    for (const fd of inherited)
      expect(wasi.descriptors.get(fd)!.resource).toMatchObject({ kernelHandle: undefined })
    const later = lanes.a.wasi.descriptors.dup(pty.master)
    const entry = wasi.descriptors.get(later)!
    expect(entry.resource).toMatchObject({ kernelHandle: descriptorHandle(entry)! })
  })
}

for (const form of [Form.LIST, Form.EXACT]) {
  test(
    `a woken lane's spawn by ${form} exports what the lane that opened its descriptors does`,
    () => withTable((lanes) => exportsAlike(lanes, form)),
    TEST_CAP_MS,
  )
  test(
    `a spawn by ${form} never carries what replaced a descriptor after the export`,
    () => withTable((lanes) => replacedAfterExport(lanes, lanes.a, form)),
    TEST_CAP_MS,
  )
  test(
    `a woken lane's spawn by ${form} never carries what replaced a descriptor after the export`,
    () => withTable((lanes) => replacedAfterWake(lanes, form)),
    TEST_CAP_MS,
  )
}

test(
  "a woken lane shares each description among its duplicates and gives its hold back once",
  () => withTable(duplicatesShare),
  TEST_CAP_MS,
)
test(
  "a woken lane maps no cell for a descriptor that was replaced, and refuses to spawn with it",
  () => withTable(replacedWhileKept),
  TEST_CAP_MS,
)
test(
  "a terminal the sleeping image did not map wakes as a view under each descriptor's own grant",
  () => withTable(relayedStaysRelayed),
  TEST_CAP_MS,
)
test(
  "a woken process forgets what it kept once each of its descriptors is open again",
  () => withTable(forgottenOnceAwake),
  TEST_CAP_MS,
)
