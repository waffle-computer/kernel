import { afterEach, expect, test } from "bun:test"
import { createSharedFilesystemWith, type SharedFilesystem } from "../browser/shared-fs.js"
import { isDiskfsOpfsExtentName, OpfsIoKind } from "../vfs/diskfs/opfs-layout.js"
import type { OpfsIoRequest, OpfsIoResponse } from "../vfs/diskfs/opfs-io-worker.js"
import { workspaceLockName } from "../vfs/diskfs/workspace-lock.js"
import { connectRuntimeView } from "../vfs/public/view.js"
import { VfsRuntimeClient } from "../vfs/runtime-bridge.js"
import { createBrowserWorkspacesApi } from "../workspaces.js"
import { installFakeBrowserStorage } from "./fixtures/fake-browser-storage.js"
import { manualClock } from "./fixtures/manual-clock.js"
import { TestOpfsWorker } from "./fixtures/opfs-worker.js"
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"

const LIMIT_MS = 10_000
/** Two of these outlast the limit; one does not. */
const SLOW_CALL_MS = 6_000
const FILE = "/saved.txt"
/** The page reads the storage call count this often, so a stop can come this much after the limit. */
const READ_MS = LIMIT_MS / 10

const teardown: (() => unknown)[] = []
afterEach(async () => {
  for (const step of teardown.splice(0).toReversed()) await step()
})

/** Let every message already posted arrive, and every message those cause. */
async function messagesArrive(): Promise<void> {
  for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve))
}

function slowDisk() {
  const time = manualClock()
  const storage = installFakeBrowserStorage()
  teardown.push(() => storage.restore())
  /** A storage call that takes `ms`, during which the page and the kernel go on running. */
  const call = async (ms: number): Promise<void> => {
    await messagesArrive()
    for (let passed = 0; passed < ms; passed += READ_MS) time.advance(READ_MS)
  }
  return { time, storage, call }
}

interface OpenOptions {
  readonly limitMs?: number
  /** Workspaces mounted at `/` and `/second`, instead of one named volume. */
  readonly workspaces?: readonly [string, string]
  /** Runs before an I/O Worker sends each answer; a returned promise holds that answer. */
  readonly onAnswer?: (
    answer: OpfsIoResponse,
    kind: OpfsIoRequest["kind"],
  ) => Promise<void> | undefined
}

/** A test I/O Worker whose answers `onAnswer` can hold. */
function answeringWorker(onAnswer: NonNullable<OpenOptions["onAnswer"]>): Worker {
  const worker = new TestOpfsWorker()
  const post = worker.postMessage.bind(worker)
  worker.postMessage = (message) => {
    post(message)
    const engine = worker.engine!
    const handle = engine.handle
    engine.handle = async (request) => {
      const answer = await handle(request)
      await onAnswer(answer.response, request.kind)
      return answer
    }
  }
  return worker.asWorker()
}

function openFilesystem(
  { clock }: ReturnType<typeof manualClock>,
  { limitMs = LIMIT_MS, workspaces, onAnswer = () => undefined }: OpenOptions = {},
) {
  let stops = 0
  const Kernel = kernelWorkerClass({
    onStop: () => stops++,
    host: { backgroundSyncClock: clock },
  })
  const filesystem = createSharedFilesystemWith(
    {
      storage: "opfs",
      ...(workspaces ? { mounts: twoVolumes(workspaces) } : { name: "slow" }),
      shutdownTimeoutMs: limitMs,
      worker: () => new Kernel() as unknown as Worker,
      opfsIo: () => answeringWorker(onAnswer),
    },
    { shutdownClock: clock },
  )
  teardown.push(() => filesystem.dispose().catch(() => {}))
  return { filesystem, stops: () => stops }
}

const twoVolumes = ([first, second]: readonly [string, string]) =>
  [
    { at: "/", type: "diskfs", workspace: first },
    { at: "/second", type: "diskfs", workspace: second, createMountPoint: true },
  ] as const

function failureOf(filesystem: SharedFilesystem): Promise<unknown> {
  return filesystem.dispose().then(
    () => undefined,
    (error: unknown) => error,
  )
}

test("a disk that needs longer than the limit in all, but not for one call, saves at disposal", async () => {
  const { time, storage, call } = slowDisk()
  const { filesystem } = openFilesystem(time)
  await filesystem.ready()
  storage.hooks.onGetFile = () => call(SLOW_CALL_MS)
  storage.hooks.onOpenSyncAccessHandle = () => call(SLOW_CALL_MS)
  await filesystem.writeFile(FILE, "saved")

  const started = time.clock.now()
  await filesystem.dispose()
  expect(time.clock.now() - started).toBeGreaterThan(LIMIT_MS)

  storage.hooks.onGetFile = undefined
  storage.hooks.onOpenSyncAccessHandle = undefined
  const reopened = openFilesystem(time).filesystem
  await reopened.ready()
  expect(new TextDecoder().decode(await reopened.readFile(FILE))).toBe("saved")
  await reopened.dispose()
})

test("a disk that stops after some calls fails disposal once the limit passes", async () => {
  const { time, storage, call } = slowDisk()
  const { filesystem, stops } = openFilesystem(time)
  await filesystem.ready()
  await filesystem.writeFile(FILE, "unsaved")
  const stuck = Promise.withResolvers<void>()
  storage.hooks.onGetFile = () => call(SLOW_CALL_MS)
  storage.hooks.onOpenSyncAccessHandle = () => {
    stuck.resolve()
    return new Promise<never>(() => {})
  }
  let settled = false
  const failure = failureOf(filesystem).finally(() => (settled = true))
  await stuck.promise
  await messagesArrive()

  for (let passed = READ_MS; passed < LIMIT_MS; passed += READ_MS) time.advance(READ_MS)
  await messagesArrive()
  expect(settled).toBe(false)
  expect(stops()).toBe(0)

  time.advance(READ_MS)
  time.advance(READ_MS)
  // The turn that answers already queued in the page get.
  time.advance(0)
  expect(await failure).toMatchObject({
    code: "OWNER_LOST",
    message: expect.stringMatching(/writes it had not synced may be lost/),
  })
  expect(stops()).toBe(1)
})

test("one storage call longer than the limit fails disposal, though it would have finished", async () => {
  const { time, storage, call } = slowDisk()
  const { filesystem } = openFilesystem(time)
  await filesystem.ready()
  await filesystem.writeFile(FILE, "unsaved")
  storage.hooks.onOpenSyncAccessHandle = () => call(LIMIT_MS + 2 * READ_MS)
  expect(await failureOf(filesystem)).toMatchObject({ code: "OWNER_LOST" })
})

const SECOND_FILE = "/second/saved.txt"
/** Longer than the longest wait between two background retries. */
const PATIENT_LIMIT_MS = 60_000
const STEP_MS = 1_000

/**
 * Two volumes, each with an unsaved file. A page sync of the first waits on a lookup its disk does
 * not answer until `answer()`.
 */
async function firstVolumeStuck({
  limitMs = PATIENT_LIMIT_MS,
  stepMs = STEP_MS,
  onAnswer,
}: Pick<OpenOptions, "limitMs" | "onAnswer"> & { readonly stepMs?: number } = {}) {
  const { time, storage } = slowDisk()
  const api = createBrowserWorkspacesApi()
  const first = (await api.create({ name: "first" })).id
  const second = (await api.create({ name: "second" })).id
  const open = () =>
    openFilesystem(time, {
      limitMs,
      workspaces: [first, second],
      ...(onAnswer ? { onAnswer } : {}),
    })
  const { filesystem, stops } = open()
  await filesystem.ready()
  await filesystem.writeFile(FILE, "first")
  const lookup = Promise.withResolvers<void>()
  const stuck = Promise.withResolvers<void>()
  storage.hooks.onGetFile = (path) => {
    if (!path.includes(first)) return
    stuck.resolve()
    return lookup.promise
  }
  const syncing = filesystem.sync().catch(() => {})
  await stuck.promise
  teardown.push(() => lookup.resolve())
  await filesystem.writeFile(SECOND_FILE, "second")
  /** Let the clock run in steps until `done`, for at most `ms`. */
  const run = async (ms: number, done: () => boolean, each?: () => void): Promise<number> => {
    const started = time.clock.now()
    while (!done() && time.clock.now() - started < ms) {
      each?.()
      time.advance(stepMs)
      await messagesArrive()
    }
    return time.clock.now() - started
  }
  const answer = async () => {
    storage.hooks.onGetFile = undefined
    lookup.resolve()
    await syncing
  }
  return { second, storage, filesystem, stops, open, run, answer }
}

/** What the second volume holds when the workspaces are opened again. */
async function savedInSecond(open: () => ReturnType<typeof openFilesystem>): Promise<string> {
  const { filesystem } = open()
  await filesystem.ready()
  const saved = await filesystem.readFile(SECOND_FILE)
  await filesystem.dispose()
  return new TextDecoder().decode(saved)
}

/** Refuse every write to a volume's extents, as a full site does, and count them. */
function refuseWrites(hooks: ReturnType<typeof slowDisk>["storage"]["hooks"]): () => number {
  let refused = 0
  hooks.write = (name) => {
    if (!isDiskfsOpfsExtentName(name)) return
    refused++
    throw new DOMException("Quota exceeded", "QuotaExceededError")
  }
  return () => refused
}

test("saves that keep failing on one volume do not keep disposal waiting for a stuck one", async () => {
  const { storage, filesystem, stops, run } = await firstVolumeStuck()
  const refused = refuseWrites(storage.hooks)
  let settled = false
  const failure = failureOf(filesystem).finally(() => (settled = true))
  await messagesArrive()
  await run(6 * PATIENT_LIMIT_MS, () => settled)
  expect(settled).toBe(true)
  expect(await failure).toMatchObject({ code: "OWNER_LOST" })
  expect(stops()).toBe(1)
  // The second volume did try to save what it had.
  expect(refused()).toBeGreaterThan(0)
})

test("a runtime view that keeps writing does not keep disposal waiting for a stuck volume", async () => {
  const { filesystem, stops, run } = await firstVolumeStuck()
  const root = await filesystem.root("/second")
  const view = await connectRuntimeView(
    filesystem.createViewPort({ filesystem: { root, writable: true } }),
  )
  let made = 0
  const write = () => view.filesystem!.mkdir(`from-view-${made++}`)
  await write()
  let settled = false
  let refusal: unknown
  const failure = failureOf(filesystem).finally(() => (settled = true))
  await messagesArrive()
  await run(
    6 * PATIENT_LIMIT_MS,
    () => settled,
    () => void write().catch((error: unknown) => (refusal = error)),
  )
  expect(settled).toBe(true)
  expect(await failure).toMatchObject({ code: "OWNER_LOST" })
  expect(stops()).toBe(1)
  // The view was told it ended.
  expect(refusal).toMatchObject({ code: "OWNER_LOST" })
})

test("a healthy volume still saves in the background while disposal waits on a stuck one", async () => {
  const { filesystem, open, run, answer } = await firstVolumeStuck()
  let settled = false
  const failure = failureOf(filesystem).finally(() => (settled = true))
  await messagesArrive()
  await run(6 * PATIENT_LIMIT_MS, () => settled)
  expect(await failure).toMatchObject({ code: "OWNER_LOST" })
  await answer()
  expect(await savedInSecond(open)).toBe("second")
})

test("a volume that can save again before disposal does so beside a stuck one", async () => {
  const { storage, filesystem, open, run, answer } = await firstVolumeStuck()
  const refused = refuseWrites(storage.hooks)
  await run(10 * STEP_MS, () => refused() > 0)
  expect(refused()).toBeGreaterThan(0)
  await messagesArrive()
  storage.hooks.write = undefined

  let settled = false
  const failure = failureOf(filesystem).finally(() => (settled = true))
  await messagesArrive()
  await run(6 * PATIENT_LIMIT_MS, () => settled)
  expect(await failure).toMatchObject({ code: "OWNER_LOST" })
  await answer()
  expect(await savedInSecond(open)).toBe("second")
})

test("a save that fails once during disposal is tried again beside a stuck volume", async () => {
  const { storage, filesystem, open, run, answer } = await firstVolumeStuck()
  const refused = refuseWrites(storage.hooks)
  let settled = false
  const failure = failureOf(filesystem).finally(() => (settled = true))
  await messagesArrive()
  await run(10 * STEP_MS, () => refused() > 0)
  expect(refused()).toBeGreaterThan(0)
  storage.hooks.write = undefined
  await run(6 * PATIENT_LIMIT_MS, () => settled)
  expect(await failure).toMatchObject({ code: "OWNER_LOST" })
  await answer()
  expect(await savedInSecond(open)).toBe("second")
})

test("a retry already running when disposal begins gets its last one within a short limit", async () => {
  const held = Promise.withResolvers<void>()
  const failed = Promise.withResolvers<void>()
  let holding = false
  const { storage, filesystem, open, run, answer } = await firstVolumeStuck({
    limitMs: 1_500,
    stepMs: 50,
    onAnswer: (response) => {
      if (!holding || response.ok) return
      held.resolve()
      return failed.promise
    },
  })
  const refused = refuseWrites(storage.hooks)
  await run(10 * STEP_MS, () => refused() > 0)
  await messagesArrive()
  const before = refused()
  holding = true
  await run(10 * STEP_MS, () => refused() > before)
  await held.promise

  let settled = false
  const failure = failureOf(filesystem).finally(() => (settled = true))
  await messagesArrive()
  holding = false
  failed.resolve()
  await messagesArrive()
  storage.hooks.write = undefined
  await run(6 * PATIENT_LIMIT_MS, () => settled)
  expect(await failure).toMatchObject({ code: "OWNER_LOST" })
  await answer()
  expect(await savedInSecond(open)).toBe("second")
})

/** Two volumes opened at `/` and `/second`, and a way to hold every lookup on one of them. */
async function twoWorkspaces(options: Pick<OpenOptions, "onAnswer" | "limitMs"> = {}) {
  const { time, storage } = slowDisk()
  const api = createBrowserWorkspacesApi()
  const first = (await api.create({ name: "first" })).id
  const second = (await api.create({ name: "second" })).id
  const workspaces = [first, second] as const
  const open = () => openFilesystem(time, { ...options, workspaces })
  const { filesystem, stops } = open()
  await filesystem.ready()
  const lookup = Promise.withResolvers<void>()
  const reached = Promise.withResolvers<void>()
  teardown.push(() => lookup.resolve())
  const hold = (workspace: string) => {
    storage.hooks.onGetFile = (path) => {
      if (!path.includes(workspace)) return
      reached.resolve()
      return lookup.promise
    }
  }
  /** Whether `workspace` frees its lock without the clock moving. */
  const closes = async (workspace: string) => {
    const held = () => storage.locks.held(workspaceLockName(workspace))
    for (let turn = 0; held() && turn < 50; turn++) await messagesArrive()
    return !held()
  }
  /** Step the clock until disposal fails for its stuck volume. */
  const failsForStuck = async (disposal: Promise<unknown>, stepMs = READ_MS) => {
    const { limitMs = LIMIT_MS } = options
    let settled = false
    void disposal.finally(() => (settled = true))
    await messagesArrive()
    for (let passed = 0; !settled && passed < 3 * limitMs; passed += stepMs) {
      time.advance(stepMs)
      await messagesArrive()
    }
    expect(settled).toBe(true)
    expect(await disposal).toMatchObject({ code: "OWNER_LOST" })
    expect(stops()).toBe(1)
  }
  /** What `file` holds once the disk answers again and both workspaces are reopened. */
  const reopenedText = async (file: string) => {
    storage.hooks.onGetFile = undefined
    lookup.resolve()
    const reopened = open().filesystem
    await reopened.ready()
    const text = new TextDecoder().decode(await reopened.readFile(file))
    await reopened.dispose()
    return text
  }
  return { time, first, second, filesystem, hold, reached, closes, failsForStuck, reopenedText }
}

const SecondVolume = { MOUNTED: "mounted", DETACHED: "detached and still held open" } as const

test.each([
  { second: SecondVolume.MOUNTED, stuck: "first", saved: SECOND_FILE },
  { second: SecondVolume.MOUNTED, stuck: "second", saved: FILE },
  { second: SecondVolume.DETACHED, stuck: "first", saved: SECOND_FILE },
  { second: SecondVolume.DETACHED, stuck: "second", saved: FILE },
] as const)(
  "$saved, just written, is saved at disposal while the $stuck volume is stuck, the second $second",
  async ({ second, stuck, saved }) => {
    const volumes = await twoWorkspaces()
    const { filesystem, reached } = volumes
    const detached = second === SecondVolume.DETACHED
    // Never closed: it is what keeps the volume open after its unmount.
    if (detached) await filesystem.root("/second")
    await filesystem.writeFile(FILE, "saved")
    await filesystem.writeFile(SECOND_FILE, "saved")
    const mount = filesystem.mounts
      .list()
      .find(({ volume }) => volume === `diskfs:${volumes.second}`)!
    if (detached) await filesystem.mounts.unmount(mount.id, { detach: true })
    volumes.hold(volumes[stuck])

    const disposal = failureOf(filesystem)
    await reached.promise
    // The clock has not moved, so no background save ran: the healthy volume's own release saved
    // the file and closed the volume while the other was stuck.
    const healthy = stuck === "first" ? volumes.second : volumes.first
    expect(await volumes.closes(healthy)).toBe(true)
    await volumes.failsForStuck(disposal)
    expect(await volumes.reopenedText(saved)).toBe("saved")
  },
)

test("a stage open on a stuck volume does not keep disposal from saving another volume", async () => {
  const { time, second, filesystem, hold, reached, failsForStuck, reopenedText } =
    await twoWorkspaces()
  const root = await filesystem.root("/second")
  await root.stageFile()
  await filesystem.writeFile(SECOND_FILE, "unsaved")
  hold(second)
  // A background save is stuck, and disposal's abort of the stage waits behind it.
  time.advance(READ_MS)
  await reached.promise
  await filesystem.writeFile(FILE, "saved")

  await failsForStuck(failureOf(filesystem))
  expect(await reopenedText(FILE)).toBe("saved")
})

test.each(["guest", "page"] as const)(
  "a directory operation of the %s on a stuck volume does not keep another volume from saving again",
  async (actor) => {
    let published: PromiseWithResolvers<void> | undefined
    const reply = Promise.withResolvers<void>()
    teardown.push(() => reply.resolve())
    const { time, second, filesystem, hold, reached, failsForStuck, reopenedText } =
      await twoWorkspaces({
        onAnswer: (_answer, kind) => {
          if (!published || kind !== OpfsIoKind.PUBLISH_ROOT) return
          published.resolve()
          return reply.promise
        },
      })
    const guest = new VfsRuntimeClient(filesystem.fork())
    teardown.push(() => guest.dispose())
    const root = await filesystem.root("/second")
    await root.chmod(".", 0o777)
    await filesystem.writeFile(FILE, "old")
    await filesystem.writeFile(SECOND_FILE, "unsaved")
    hold(second)
    published = Promise.withResolvers()
    time.advance(READ_MS)
    await Promise.all([reached.promise, published.promise])

    // The root's first save is on disk but not answered yet when the second write comes.
    await filesystem.writeFile(FILE, "new")
    let made = false
    const making =
      actor === "guest" ? guest.client.mkdir("/second/dir") : filesystem.mkdirp("/second/dir")
    void Promise.resolve(making).then(
      () => (made = true),
      () => {},
    )
    await messagesArrive()
    expect(made).toBe(false)
    published = undefined
    reply.resolve()
    await messagesArrive()

    await failsForStuck(failureOf(filesystem))
    expect(await reopenedText(FILE)).toBe("new")
  },
)

test("a limit shorter than the usual delay before a save still saves a healthy volume", async () => {
  const { first, filesystem, hold, reached, failsForStuck, reopenedText } = await twoWorkspaces({
    limitMs: 25,
  })
  await filesystem.writeFile(SECOND_FILE, "old")
  // Not the first volume: it would open its files now, and make no lookup to hold later.
  const root = await filesystem.root("/second")
  await root.sync()
  await root.close()
  await filesystem.writeFile(FILE, "unsaved")
  hold(first)
  // The page joins this sync before it asks the kernel to dispose, so no release starts.
  void filesystem.sync().catch(() => {})
  await reached.promise
  await filesystem.writeFile(SECOND_FILE, "new")

  await failsForStuck(failureOf(filesystem), 1)
  expect(await reopenedText(SECOND_FILE)).toBe("new")
})

test("a save that failed after disposal began is made by the final sync once there is room", async () => {
  const { storage, filesystem, open, run, answer } = await firstVolumeStuck()
  const refused = refuseWrites(storage.hooks)
  const disposed = failureOf(filesystem)
  await messagesArrive()
  await run(10 * STEP_MS, () => refused() > 0)
  expect(refused()).toBeGreaterThan(0)
  storage.hooks.write = undefined
  await answer()
  expect(await disposed).toBeUndefined()

  const reopened = open().filesystem
  await reopened.ready()
  expect(new TextDecoder().decode(await reopened.readFile(FILE))).toBe("first")
  expect(new TextDecoder().decode(await reopened.readFile(SECOND_FILE))).toBe("second")
  await reopened.dispose()
})

test("a volume that still cannot save at the final sync is reported by disposal", async () => {
  const { second, storage, filesystem, run, answer } = await firstVolumeStuck()
  const refused = refuseWrites(storage.hooks)
  const disposed = failureOf(filesystem)
  await messagesArrive()
  await run(10 * STEP_MS, () => refused() > 0)
  await answer()
  expect(String(await disposed)).toContain(second)
})
