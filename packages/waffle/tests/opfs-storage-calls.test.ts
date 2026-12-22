import { afterEach, expect, test } from "bun:test"
import { OPEN_INTENT_BYTES } from "../vfs/diskfs/format.js"
import {
  OpfsIoWorkerEngine,
  type OpfsIoRequest,
  type OpfsIoResponse,
} from "../vfs/diskfs/opfs-io-worker.js"
import { DISKFS_OPFS_META, DISKFS_OPFS_RESERVE, OpfsIoKind } from "../vfs/diskfs/opfs-layout.js"
import { countStorageCalls } from "../vfs/diskfs/storage-calls.js"
import { BLOCK_SIZE } from "../vfs/types.js"
import { installFakeBrowserStorage } from "./fixtures/fake-browser-storage.js"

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

const publishRequest: EngineRequest = {
  kind: OpfsIoKind.PUBLISH_ROOT,
  expectedSequence: "0",
  slot: 0,
  bytes: new ArrayBuffer(BLOCK_SIZE),
}

const reserveRequest: EngineRequest = { kind: OpfsIoKind.HOLD_RESERVE, bytes: BLOCK_SIZE }

/**
 * An engine, the storage calls it starts in order, and each call that started before the one ahead
 * of it was counted.
 */
function countedEngine() {
  // Empty, so the engine elects a root and a later search for it takes every step.
  const { hooks, restore } = installFakeBrowserStorage({ empty: true })
  const count = new Int32Array(1)
  countStorageCalls(count)
  teardown.push(restore, () => countStorageCalls(new Int32Array(1)))
  let log: string[] = []
  let uncounted: string[] = []
  let counted = 0
  const started = (label: string) => {
    const previous = log.at(-1)
    if (previous !== undefined && count[0] === counted) uncounted.push(`${previous}, ${label}`)
    counted = count[0]!
    log.push(label)
  }
  hooks.read = (name) => started(`read ${name}`)
  hooks.write = (name) => started(`write ${name}`)
  hooks.truncate = (name) => started(`truncate ${name}`)
  hooks.flush = (name) => started(`flush ${name}`)
  hooks.close = (name) => started(`close ${name}`)
  hooks.onGetDirectory = () => started("find directory")
  hooks.onGetFile = () => started("find file")
  hooks.onReadFile = () => started("read file")
  hooks.onOpenSyncAccessHandle = () => started("open")
  hooks.onRemoveEntry = () => started("remove")
  hooks.onList = () => started("list")

  const engine = new OpfsIoWorkerEngine()
  let id = 0
  const ask = async (body: EngineRequest, incarnation = 1): Promise<OpfsIoResponse> => {
    log = []
    uncounted = []
    const request = { ...body, id: ++id, incarnation } as OpfsIoRequest
    const { response } = await engine.handle(request)
    if (log.length > 0 && count[0] === counted) uncounted.push(`${log.at(-1)}, answer`)
    return response
  }
  return { hooks, ask, started, log: () => log, uncounted: () => uncounted }
}

test("every volume request counts each storage call before it starts the next", async () => {
  const { ask, log, uncounted } = countedEngine()
  const addresses = EXTENTS.map((extent) => ({ extent, block: 0 }))
  const steps: readonly (readonly [EngineRequest, number])[] = [
    [openRequest(true), 1],
    [writeRequest(), 1],
    [publishRequest, 1],
    [{ kind: OpfsIoKind.PROVISION, extent: 3 }, 1],
    [{ kind: OpfsIoKind.EXTENT_LENGTHS, extents: EXTENTS }, 1],
    [{ kind: OpfsIoKind.READ, extent: 0, block: 0 }, 1],
    [{ kind: OpfsIoKind.READ_BATCH, addresses }, 1],
    [{ kind: OpfsIoKind.READ_AHEAD, extent: 0, startBlock: 0, maxBlocks: 4 }, 1],
    [{ kind: OpfsIoKind.READ_META, slot: 0 }, 1],
    [reserveRequest, 1],
    [{ kind: OpfsIoKind.TRUNCATE_EXTENT, extent: 1, blockCount: 0 }, 1],
    [{ kind: OpfsIoKind.RECLAIM_EXTENT, extent: 2 }, 1],
    [{ kind: OpfsIoKind.CHECK }, 1],
    [{ kind: OpfsIoKind.DETACH, stamp: true }, 1],
    // A volume that comes back after a park, whose storage has to be found again.
    [openRequest(false), 2],
  ]
  for (const [request, incarnation] of steps) {
    expect(await ask(request, incarnation)).toMatchObject({ ok: true })
    expect(log().length).toBeGreaterThan(0)
    expect({ kind: request.kind, uncounted: uncounted() }).toEqual({
      kind: request.kind,
      uncounted: [],
    })
  }
})

test("a reserve that meets the quota counts the failed resize before it closes the file", async () => {
  const { hooks, ask, started, log, uncounted } = countedEngine()
  await ask(openRequest(true))
  hooks.truncate = (name) => {
    started(`truncate ${name}`)
    throw new DOMException("Quota exceeded", "QuotaExceededError")
  }
  expect(await ask(reserveRequest)).toMatchObject({ ok: false, code: "ENOSPC" })
  const resize = log().indexOf(`truncate ${DISKFS_OPFS_RESERVE}`)
  expect(log()[resize + 1]).toBe(`close ${DISKFS_OPFS_RESERVE}`)
  expect(uncounted()).toEqual([])
})

test("a lookup that fails is counted before the engine looks for what went wrong", async () => {
  const { hooks, ask, started, log, uncounted } = countedEngine()
  await ask(openRequest(true))
  hooks.onGetFile = () => {
    started("find file")
    throw new DOMException("disk error", "UnknownError")
  }
  const read = { kind: OpfsIoKind.READ, extent: 0, block: 0 } as const
  expect(await ask(read)).toMatchObject({ ok: false })
  expect(log().length).toBeGreaterThan(1)
  expect(uncounted()).toEqual([])
})

test("a failed root flush still faults the volume", async () => {
  const { hooks, ask, started, log, uncounted } = countedEngine()
  await ask(openRequest(true))
  await ask(writeRequest())
  hooks.flush = (name) => {
    started(`flush ${name}`)
    if (name === DISKFS_OPFS_META) throw new DOMException("disk error", "UnknownError")
  }
  const failure = { ok: false, fatalFault: true, message: "disk error" }
  expect(await ask(publishRequest)).toMatchObject(failure)
  const root = [`write ${DISKFS_OPFS_META}`, `flush ${DISKFS_OPFS_META}`]
  expect(log().filter((entry) => root.includes(entry))).toEqual(root)
  expect(uncounted()).toEqual([])
  hooks.flush = undefined
  expect(await ask(publishRequest)).toMatchObject({ ok: false, fatalFault: true })
})
