import { afterEach, expect, test } from "bun:test"
import { OPEN_INTENT_BYTES } from "../vfs/diskfs/format.js"
import {
  OpfsIoWorkerEngine,
  type OpfsIoRequest,
  type OpfsIoResponse,
} from "../vfs/diskfs/opfs-io-worker.js"
import {
  DISKFS_OPFS_META,
  DISKFS_OPFS_RESERVE,
  OpfsIoKind,
  opfsExtentFileName,
} from "../vfs/diskfs/opfs-layout.js"
import { OpfsMessage } from "../vfs/diskfs/opfs-messages.js"
import { BLOCK_SIZE } from "../vfs/types.js"
import { installFakeBrowserStorage } from "./fixtures/fake-browser-storage.js"
import { manualClock } from "./fixtures/manual-clock.js"

const SLOW_CALL_MS = 6_000
const FAST_CALL_MS = 1
const EXTENTS = [0, 1, 2]

const teardown: (() => void)[] = []
afterEach(() => {
  for (const step of teardown.splice(0).toReversed()) step()
})

type EngineRequest = OpfsIoRequest extends infer Request
  ? Request extends OpfsIoRequest
    ? Omit<Request, "id" | "incarnation">
    : never
  : never

const openRequest = (create: boolean): EngineRequest => ({
  kind: OpfsIoKind.OPEN,
  dirName: "volume",
  create,
  readOnly: false,
  maxHandles: 8,
  handoffMs: 0,
  openToken: new ArrayBuffer(OPEN_INTENT_BYTES),
})

const writeRequest = (): EngineRequest => ({
  kind: OpfsIoKind.WRITE_RUNS,
  runs: EXTENTS.map((extent) => ({ extent, startBlock: 0, bytes: new ArrayBuffer(BLOCK_SIZE) })),
  createExtents: EXTENTS,
})

const publishRequest = (expected: number): EngineRequest => ({
  kind: OpfsIoKind.PUBLISH_ROOT,
  expectedSequence: String(expected),
  slot: 0,
  bytes: new ArrayBuffer(BLOCK_SIZE),
})

/** An engine that logs, in order, each storage call it starts and each report it sends. */
function loggedEngine() {
  const time = manualClock()
  // Empty, so the engine elects a root and a later search for it takes every step.
  const { hooks, restore } = installFakeBrowserStorage({ empty: true })
  teardown.push(restore)
  let log: string[] = []
  let callMs = 0
  const call = (label: string) => {
    log.push(label)
    time.advance(callMs)
  }
  hooks.read = (name) => call(`read ${name}`)
  hooks.write = (name) => call(`write ${name}`)
  hooks.truncate = (name) => call(`truncate ${name}`)
  hooks.flush = (name) => call(`flush ${name}`)
  hooks.close = (name) => call(`close ${name}`)
  hooks.onGetDirectory = () => call("find directory")
  hooks.onGetFile = () => call("find file")
  hooks.onReadFile = () => call("read file")
  hooks.onOpenSyncAccessHandle = () => call("open")
  hooks.onRemoveEntry = () => call("remove")
  hooks.onList = () => call("list")

  const engine = new OpfsIoWorkerEngine((notice) => log.push(notice.type), time.clock.now)
  let id = 0
  /** Send one request whose storage calls take `ms` each. */
  const ask = async (body: EngineRequest, ms = 0, incarnation = 1): Promise<OpfsIoResponse> => {
    log = []
    callMs = ms
    return (await engine.handle({ ...body, id: ++id, incarnation } as OpfsIoRequest)).response
  }
  /** The log of a request that must succeed. */
  const serve = async (body: EngineRequest, ms = 0, incarnation = 1): Promise<string[]> => {
    expect(await ask(body, ms, incarnation)).toMatchObject({ ok: true })
    return log
  }
  return { hooks, ask, serve }
}

/** Each pair of storage calls with no report between them. */
function unreported(log: readonly string[]): string[] {
  return log.flatMap((entry, at) => {
    const next = log[at + 1]
    if (entry === OpfsMessage.PROGRESS || next === undefined || next === OpfsMessage.PROGRESS)
      return []
    return [`${entry}, ${next}`]
  })
}

test("on a slow disk every request reports each storage call before it starts the next", async () => {
  const { serve } = loggedEngine()
  await serve(openRequest(true))
  const steps: readonly (readonly [EngineRequest, number])[] = [
    [writeRequest(), 1],
    [publishRequest(0), 1],
    [{ kind: OpfsIoKind.PROVISION, extent: 3 }, 1],
    [{ kind: OpfsIoKind.EXTENT_LENGTHS, extents: EXTENTS }, 1],
    [{ kind: OpfsIoKind.READ, extent: 0, block: 0 }, 1],
    [
      { kind: OpfsIoKind.READ_BATCH, addresses: EXTENTS.map((extent) => ({ extent, block: 0 })) },
      1,
    ],
    [{ kind: OpfsIoKind.READ_AHEAD, extent: 0, startBlock: 0, maxBlocks: 4 }, 1],
    [{ kind: OpfsIoKind.READ_META, slot: 0 }, 1],
    [{ kind: OpfsIoKind.HOLD_RESERVE, bytes: BLOCK_SIZE }, 1],
    [{ kind: OpfsIoKind.TRUNCATE_EXTENT, extent: 1, blockCount: 0 }, 1],
    [{ kind: OpfsIoKind.RECLAIM_EXTENT, extent: 2 }, 1],
    [{ kind: OpfsIoKind.CHECK }, 1],
    [{ kind: OpfsIoKind.DETACH, stamp: true }, 1],
    // A volume that comes back after a park, whose storage has to be found again.
    [openRequest(false), 2],
  ]
  const missed: string[] = []
  for (const [request, incarnation] of steps) {
    const log = await serve(request, SLOW_CALL_MS, incarnation)
    missed.push(...unreported(log).map((pair) => `${request.kind}: ${pair}`))
  }
  expect(missed).toEqual([])
})

test("a checkpoint reports the finished root write before it flushes it, after every extent", async () => {
  const { serve } = loggedEngine()
  await serve(openRequest(true))
  await serve(writeRequest())
  const log = await serve(publishRequest(0), SLOW_CALL_MS)
  const steps = EXTENTS.map((extent) => `flush ${opfsExtentFileName(extent)}`).concat(
    `write ${DISKFS_OPFS_META}`,
    `flush ${DISKFS_OPFS_META}`,
  )
  expect(log.slice(log.indexOf(steps[0]!))).toEqual(
    steps.flatMap((step) => [step, OpfsMessage.PROGRESS]),
  )
})

test("the first change to a volume reports its written token before it flushes it", async () => {
  const { serve } = loggedEngine()
  await serve(openRequest(true))
  const log = await serve({ kind: OpfsIoKind.HOLD_RESERVE, bytes: BLOCK_SIZE }, SLOW_CALL_MS)
  expect(log.slice(0, 4)).toEqual([
    `write ${DISKFS_OPFS_META}`,
    OpfsMessage.PROGRESS,
    `flush ${DISKFS_OPFS_META}`,
    OpfsMessage.PROGRESS,
  ])
  expect(log).toContain(`truncate ${DISKFS_OPFS_RESERVE}`)
})

test("a root flush that fails after its write was reported still faults the volume", async () => {
  const { hooks, ask, serve } = loggedEngine()
  await serve(openRequest(true))
  await serve(writeRequest())
  hooks.flush = (name) => {
    if (name === DISKFS_OPFS_META) throw new DOMException("disk error", "UnknownError")
  }
  expect(await ask(publishRequest(0), SLOW_CALL_MS)).toMatchObject({ ok: false, fatalFault: true })
  hooks.flush = undefined
  expect(await ask(publishRequest(0))).toMatchObject({ ok: false, fatalFault: true })
})

test("a fast disk reports nothing", async () => {
  const { serve } = loggedEngine()
  await serve(openRequest(true))
  const log = (await serve(writeRequest(), FAST_CALL_MS)).concat(
    await serve(publishRequest(0), FAST_CALL_MS),
  )
  expect(log.length).toBeGreaterThan(EXTENTS.length)
  expect(log).not.toContain(OpfsMessage.PROGRESS)
})
