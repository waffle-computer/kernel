import { describe, expect, test } from "bun:test"
import { createRuntimeTerminalCodec } from "../browser/runtime-terminals.js"
import { keepDescriptions } from "../browser/worker/kept-descriptions.js"
import type { KeptDescription } from "../core/descriptor-adopt.js"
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
import { fdstatLane, openLane, relayLanePreview1 } from "./fixtures/relay-lane-ops.js"
import { eventually, TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import { makeS2a2OwnerEnv } from "./fixtures/s2a2-harness.js"
import { withTtyLanes, type TtyLanes } from "./fixtures/tty-lanes.js"

// A process that slept has a new lane, which adopts the slots its last image held. Here that lane
// joins the process while the lane that opened them still runs, so both can export the same table.

/** How a spawn request names the child's descriptors. */
const Form = { LIST: "list", EXACT: "exact table" } as const
type Form = (typeof Form)[keyof typeof Form]

/** Which lane spawns. */
const Lane = { OPENER: "opened its descriptors", WOKEN: "woke with its descriptors" } as const
type Lane = (typeof Lane)[keyof typeof Lane]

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

/** Run `check` on the lane `which` names. */
function onLane(lanes: TtyLanes, which: Lane, check: (lane: KernelLane) => Promise<void>) {
  if (which === Lane.OPENER) return check(lanes.a)
  return withWokenLane(lanes, keepDescriptions(lanes.a.wasi.descriptors), check)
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
    ...makeS2a2OwnerEnv().transport,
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

for (const form of [Form.LIST, Form.EXACT]) {
  test(
    `a woken lane's spawn by ${form} exports what the lane that opened its descriptors does`,
    () =>
      withTable(async (lanes) => {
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
          // The very cells, so parent and child still share each description.
          for (const fd of [pty.master, pty.slave])
            expect(tokenOf(after, fd).fdflags).toBe(tokenOf(before, fd).fdflags)
          expect(tokenOf(after, hosts).offset).toBe(tokenOf(before, hosts).offset)
          await stageAndRelease(lanes, form, after)
        })
      }),
    TEST_CAP_MS,
  )

  for (const which of [Lane.OPENER, Lane.WOKEN]) {
    describe(`a spawn by ${form} from the lane that ${which}`, () => {
      test(
        "never carries what replaced a descriptor after the export",
        () =>
          withTable(async (lanes) => {
            const pty = lanes.openPty()
            const file = open(lanes.a, FILE, 0, O_CREAT)
            await onLane(lanes, which, async (lane) => {
              const exported = exportSpawn(lane, form, [pty.master, file])
              const other = lanes.openPty()
              const another = open(lanes.a, FILE, 0, O_CREAT)
              const { descriptors } = lane.wasi
              expect(descriptors.renumber(other.master, pty.master)).toBe(true)
              expect(descriptors.renumber(another, file)).toBe(true)
              // The request names the terminal that was closed, and the owner refuses its hold.
              const { endpointId } = tokenOf(exported, pty.master)
              expect(endpointId).toBe(pty.masterId)
              await eventually(() => lanes.terminals.readSlot(pty.slot).slave.hangup, true)
              expect(await lanes.retainForExec(pty.masterId)).toBeUndefined()
              expect(await lanes.retainForExec(other.masterId)).toBeNumber()
              // The kernel's copy refuses the file's slot by its incarnation.
              await expect(stageAndRelease(lanes, form, exported)).rejects.toMatchObject({
                errno: ProcessErrno.BADF,
              })
            })
          }),
        TEST_CAP_MS,
      )
    })
  }
}

test(
  "a woken lane shares each description among its duplicates and gives its hold back once",
  () =>
    withTable(async (lanes) => {
      const pty = lanes.openPty()
      const alias = lanes.a.wasi.descriptors.dup(pty.master)
      const hosts = open(lanes.a, `etc/${SyntheticFile.HOSTS}`)
      await withWokenLane(lanes, keepDescriptions(lanes.a.wasi.descriptors), async (woken) => {
        const { descriptors } = woken.wasi
        expect(descriptors.get(alias)!.description).toBe(descriptors.get(pty.master)!.description)
        expect(woken.call("fd_fdstat_set_flags", alias, FDFLAG_NONBLOCK)).toBe(0)
        for (const lane of [woken, lanes.a])
          expect(fdstatLane(lane, pty.master).fdflags).toBe(FDFLAG_NONBLOCK)
        // Another sleep keeps the same cells.
        const again = keepDescriptions(descriptors)
        const first = keepDescriptions(lanes.a.wasi.descriptors)
        expect(again.map(({ id }) => id)).toEqual(first.map(({ id }) => id))
        for (const [at, { cell }] of again.entries()) expect(cell).toBe(first[at]!.cell!)
        closed(woken, [pty.master])
        await lanes.owner.settled()
        expect(lanes.terminals.readSlot(pty.slot).slave.hangup).toBe(false)
        expect(fdstatLane(woken, alias).errno).toBe(0)
        closed(woken, [alias, hosts])
        await eventually(() => lanes.terminals.readSlot(pty.slot).slave.hangup, true)
      })
    }),
  TEST_CAP_MS,
)

test(
  "a woken lane keeps no cell for a descriptor it did not hold, and still refuses to spawn with it",
  () =>
    withTable(async (lanes) => {
      const pty = lanes.openPty()
      const kept = keepDescriptions(lanes.a.wasi.descriptors)
      const other = lanes.openPty()
      expect(lanes.a.wasi.descriptors.renumber(other.master, pty.master)).toBe(true)
      await withWokenLane(lanes, kept, async (woken) => {
        const refused = expect.objectContaining({ errno: ProcessErrno.NOTSUP })
        expect(() => exportSpawn(woken, Form.LIST, [pty.master])).toThrow(refused)
        expect(() => exportSpawn(woken, Form.EXACT, [])).toThrow(refused)
        expect(exportSpawn(woken, Form.LIST, [pty.slave]).resources).toHaveLength(1)
      })
    }),
  TEST_CAP_MS,
)
