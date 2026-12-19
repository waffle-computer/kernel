import { expect, test } from "bun:test"
import { TmpfsDriver } from "../vfs/tmpfs.js"
import {
  MutationKind,
  ROOT_CALLER,
  WatchChangeKind,
  type InodeId,
  type WatchBatch,
} from "../vfs/types.js"
import {
  VfsWatchManager,
  WatchIndex,
  type IndexedWatch,
  type MutationWatchEvent,
  type WatchSubscriptionOptions,
} from "../vfs/watch.js"

const enc = new TextEncoder()
const dec = new TextDecoder()

/** An in-memory volume that counts the lookups watch delivery makes, and can hold one back. */
class ProbedTmpfs extends TmpfsDriver {
  linkLookups = 0
  directoryLookups = 0
  /** Awaited by the next parent-link lookup, once its answer is known. */
  hold: Promise<void> | undefined
  failLookups = false
  truncateLookups = false

  override async getParentLinks(inode: InodeId, limit?: number) {
    this.linkLookups++
    if (this.failLookups) throw new Error("parent lookup failed")
    const found = await super.getParentLinks(inode, this.truncateLookups ? 1 : limit)
    const hold = this.hold
    this.hold = undefined
    await hold
    return found
  }

  override getDirectoryParent(inode: InodeId) {
    this.directoryLookups++
    return super.getDirectoryParent(inode)
  }
}

type Named = { readonly parent: InodeId; readonly name: string }

/** A watch manager over one volume, with changes described the way the engine reports them. */
function volume() {
  const driver = new ProbedTmpfs()
  const manager = new VfsWatchManager()
  let mutation = 0n

  const create = async (nodeKind: "file" | "directory", at: Named): Promise<InodeId> => {
    const applied = await driver.apply(ROOT_CALLER, {
      kind: MutationKind.CREATE,
      parent: at.parent,
      name: enc.encode(at.name),
      nodeKind,
      mode: 0o755,
      uid: 0,
      gid: 0,
      exclusive: true,
    })
    return applied.inode!.ino
  }
  const emit = (
    event: Pick<MutationWatchEvent, "kind" | "inode"> & Partial<MutationWatchEvent>,
  ): Promise<void> =>
    manager.emitMutation({
      mountId: "source",
      driver,
      mutation: ++mutation,
      entryKind: "file",
      file: `file-${event.inode}`,
      ...event,
    })
  return {
    driver,
    manager,
    emit,
    folder: (parent: InodeId, name: string) => create("directory", { parent, name }),
    file: (parent: InodeId, name: string) => create("file", { parent, name }),
    link: (targetIno: InodeId, at: Named) =>
      driver.apply(ROOT_CALLER, {
        kind: MutationKind.LINK,
        parent: at.parent,
        name: enc.encode(at.name),
        targetIno,
      }),
    /** An entry appears under a name, as `creat` and `mkdir` report it. */
    created: (inode: InodeId, at: Named) =>
      emit({
        kind: WatchChangeKind.CREATE,
        inode,
        parentInode: at.parent,
        name: enc.encode(at.name),
      }),
    /** Contents change through a descriptor, which names no folder. */
    written: (inode: InodeId, coalesceStream?: symbol) =>
      emit({ kind: WatchChangeKind.MODIFY, inode, ...(coalesceStream ? { coalesceStream } : {}) }),
    renamed: (inode: InodeId, from: Named, to: Named, exchangedWith?: InodeId) =>
      emit({
        kind: WatchChangeKind.RENAME,
        inode,
        fromParentInode: from.parent,
        fromName: enc.encode(from.name),
        parentInode: to.parent,
        name: enc.encode(to.name),
        ...(exchangedWith === undefined
          ? {}
          : {
              exchanged: {
                entryKind: "file",
                file: `file-${exchangedWith}`,
                inode: exchangedWith,
              },
            }),
      }),
    watch: (rootInode: InodeId, options: Partial<WatchSubscriptionOptions> = {}) =>
      manager.subscribe({ mountId: "source", driver, rootInode, recursive: false, ...options }),
  }
}

type Volume = ReturnType<typeof volume>
type Opened = ReturnType<Volume["watch"]>

function describe(batch: WatchBatch): string {
  if (batch.kind === "durable") return "durable"
  if (batch.kind === "gap") return `gap ${batch.reason}`
  return batch.changes
    .map((change) => {
      const from = change.from ? `${dec.decode(change.from)} -> ` : ""
      return `${change.kind} ${from}${dec.decode(change.path) || "."}`
    })
    .join(", ")
}

/** Read a watch as batches arrive, appending `label: batch` to a log shared between watches. */
function follow(watch: Opened, label: string, log: string[]): Opened {
  void (async () => {
    for await (const batch of watch.iterable) log.push(`${label}: ${describe(batch)}`)
    log.push(`${label}: end`)
  })()
  return watch
}

/** Let every delivery already on its way reach the readers. */
const settle = () => Bun.sleep(0)

/** Read exactly `count` batches that are already queued. */
async function take(watch: Opened, count: number): Promise<WatchBatch[]> {
  const iterator = watch.iterable[Symbol.asyncIterator]()
  const batches: WatchBatch[] = []
  while (batches.length < count) {
    const next = await Promise.race([iterator.next(), settle()])
    if (!next) throw new Error(`watch queued ${batches.length} of ${count} batches`)
    if (next.done) throw new Error("watch ended")
    batches.push(next.value)
  }
  return batches
}

test("a change visits only the path watches it can reach", async () => {
  const v = volume()
  const { rootInode } = v.driver
  const quiet = await v.folder(rootInode, "quiet")
  const busy = await v.folder(rootInode, "busy")
  const nested = await v.folder(quiet, "nested")
  const file = await v.file(quiet, "file")
  const visited: string[] = []
  const log: string[] = []
  for (let index = 0; index < 40; index++) {
    const folder = await v.folder(busy, `watched-${index}`)
    v.watch(folder, {
      isCoveredInView: () => {
        visited.push(`watched-${index}`)
        return false
      },
    })
  }

  await v.created(nested, { parent: quiet, name: "nested" })
  expect(v.driver.linkLookups).toBe(0)
  await v.renamed(nested, { parent: quiet, name: "nested" }, { parent: quiet, name: "moved" })
  await v.written(file)
  expect(v.driver.linkLookups).toBe(1)
  expect(v.driver.directoryLookups).toBe(0)
  expect(visited).toEqual([])

  follow(
    v.watch(quiet, {
      isCoveredInView: () => {
        visited.push("quiet")
        return false
      },
    }),
    "quiet",
    log,
  )
  await v.written(file)
  await settle()
  expect(visited).toEqual(["quiet"])
  expect(log).toEqual(["quiet: modify file"])
})

test("only a recursive watch climbs from the changed folder", async () => {
  const v = volume()
  const a = await v.folder(v.driver.rootInode, "a")
  const b = await v.folder(a, "b")
  const file = await v.file(b, "file")
  const log: string[] = []
  follow(v.watch(b), "b", log)
  follow(v.watch(a), "a", log)
  await v.written(file)
  expect(v.driver.directoryLookups).toBe(0)
  follow(v.watch(v.driver.rootInode, { recursive: true }), "root", log)
  await v.written(file)
  expect(v.driver.directoryLookups).toBe(2)
  await settle()
  expect(log).toEqual(["b: modify file", "b: modify file", "root: modify a/b/file"])
})

test("a watch opened during a parent lookup misses that change and gets the next", async () => {
  const v = volume()
  const { rootInode } = v.driver
  const file = await v.file(rootInode, "file")
  const log: string[] = []
  follow(v.watch(rootInode), "before", log)
  const { promise: held, resolve: release } = Promise.withResolvers<void>()
  v.driver.hold = held
  const first = v.written(file)
  follow(v.watch(rootInode), "after, folder", log)
  follow(v.watch(rootInode, { recursive: true }), "after, recursive", log)
  follow(v.watch(file, { target: "inode" }), "after, inode", log)
  release()
  await first
  await settle()
  expect(log).toEqual(["before: modify file"])
  log.length = 0
  await v.written(file)
  await settle()
  expect(log).toEqual([
    "before: modify file",
    "after, folder: modify file",
    "after, recursive: modify file",
    "after, inode: modify .",
  ])
})

test("a watch opened while a truncated lookup runs gets no gap for it", async () => {
  const v = volume()
  const file = await v.file(v.driver.rootInode, "file")
  const log: string[] = []
  follow(v.watch(v.driver.rootInode), "before", log)
  v.driver.failLookups = true
  const first = v.written(file)
  follow(v.watch(v.driver.rootInode), "after", log)
  await first
  await settle()
  expect(log).toEqual(["before: gap overflow"])
})

for (const fault of ["truncateLookups", "failLookups"] as const)
  test(`${fault}: every path watch gets a gap and identity watches lose nothing`, async () => {
    const v = volume()
    const { rootInode } = v.driver
    const elsewhere = await v.folder(rootInode, "elsewhere")
    const file = await v.file(rootInode, "file")
    const other = await v.file(rootInode, "other")
    await v.link(file, { parent: rootInode, name: "alias" })
    const log: string[] = []
    follow(v.watch(elsewhere), "elsewhere", log)
    follow(v.watch(file, { target: "inode" }), "file", log)
    follow(v.watch(elsewhere, { recursive: true }), "recursive", log)
    follow(v.watch(other, { target: "inode" }), "other", log)
    follow(v.watch(rootInode), "root", log)
    v.driver[fault] = true
    await v.written(file)
    await settle()
    expect(log).toEqual([
      "elsewhere: gap overflow",
      "file: modify .",
      "recursive: gap overflow",
      "root: gap overflow",
    ])
  })

test("a rename reaches both folders, both exchanged inodes and nothing else", async () => {
  const v = volume()
  const { rootInode } = v.driver
  const from = await v.folder(rootInode, "from")
  const to = await v.folder(rootInode, "to")
  const bystander = await v.folder(rootInode, "bystander")
  const a = await v.file(from, "a")
  const b = await v.file(to, "b")
  const log: string[] = []
  follow(v.watch(b, { target: "inode" }), "inode b", log)
  follow(v.watch(to), "to", log)
  follow(v.watch(bystander), "bystander", log)
  follow(v.watch(from), "from", log)
  follow(v.watch(rootInode, { recursive: true }), "root", log)
  follow(v.watch(a, { target: "inode" }), "inode a", log)

  await v.renamed(a, { parent: from, name: "a" }, { parent: to, name: "c" })
  await settle()
  expect(log).toEqual([
    "to: create c",
    "from: remove a",
    "root: rename from/a -> to/c",
    "inode a: rename .",
  ])
  log.length = 0
  await v.renamed(a, { parent: from, name: "a" }, { parent: to, name: "b" }, b)
  await settle()
  expect(log).toEqual([
    "inode b: rename .",
    "to: create b, remove b",
    "from: remove a, create a",
    "root: rename from/a -> to/b, rename to/b -> from/a",
    "inode a: rename .",
  ])
  log.length = 0
  await v.renamed(a, { parent: from, name: "a" }, { parent: from, name: "z" })
  await settle()
  expect(log).toEqual(["from: rename a -> z", "root: rename from/a -> from/z", "inode a: rename ."])
})

test("a write reaches the folder of every hard link once, with all its names there", async () => {
  const v = volume()
  const { rootInode } = v.driver
  const one = await v.folder(rootInode, "one")
  const two = await v.folder(rootInode, "two")
  const three = await v.folder(rootInode, "three")
  const file = await v.file(one, "first")
  await v.link(file, { parent: one, name: "second" })
  await v.link(file, { parent: two, name: "third" })
  const log: string[] = []
  follow(v.watch(three), "three", log)
  follow(v.watch(two), "two", log)
  follow(v.watch(one), "one", log)
  await v.written(file)
  await settle()
  expect(log).toEqual(["two: modify third", "one: modify first, modify second"])
})

test("views of one volume share its changes, hide covered nodes and end on their own", async () => {
  const v = volume()
  const { rootInode } = v.driver
  const covered = await v.folder(rootInode, "covered")
  const log: string[] = []
  follow(v.watch(rootInode), "source", log)
  follow(
    v.watch(rootInode, { mountId: "bind", isCoveredInView: (inode) => inode === covered }),
    "bind",
    log,
  )
  follow(v.watch(covered, { mountId: "bind" }), "bind, below", log)
  await v.created(covered, { parent: rootInode, name: "covered" })
  await v.created(99n, { parent: rootInode, name: "seen" })
  await settle()
  expect(log).toEqual(["source: create covered", "source: create seen", "bind: create seen"])
  log.length = 0
  v.manager.invalidateMount("bind", "reopened")
  expect(v.manager.size).toBe(1)
  await v.created(99n, { parent: rootInode, name: "later" })
  await settle()
  expect(log.toSorted()).toEqual(
    ["bind", "bind, below"]
      .flatMap((label) => [`${label}: gap reopened`, `${label}: end`])
      .concat("source: create later")
      .toSorted(),
  )
})

test("a stream's next frame extends an unread batch without another parent lookup", async () => {
  const v = volume()
  const file = await v.file(v.driver.rootInode, "file")
  const folder = v.watch(v.driver.rootInode)
  const inode = v.watch(file, { target: "inode" })
  const stream = Symbol("stream")
  await v.written(file, stream)
  await v.written(file, stream)
  await v.written(file, stream)
  expect(v.driver.linkLookups).toBe(1)
  await v.written(file)
  for (const watch of [folder, inode]) {
    const batches = await take(watch, 2)
    expect(batches.map((batch) => batch.kind === "changes" && batch.mutation)).toEqual([3n, 4n])
  }
})

test("a watch that read the first frame gets a new batch while an unread one is extended", async () => {
  const v = volume()
  const file = await v.file(v.driver.rootInode, "file")
  const reading = v.watch(v.driver.rootInode)
  const unread = v.watch(v.driver.rootInode)
  const stream = Symbol("stream")
  await v.written(file, stream)
  expect(await take(reading, 1)).toMatchObject([{ mutation: 1n }])
  await v.written(file, stream)
  expect(await take(reading, 1)).toMatchObject([{ mutation: 2n }])
  expect(await take(unread, 1)).toMatchObject([{ mutation: 2n }])
  await v.written(file)
  expect(await take(unread, 1)).toMatchObject([{ mutation: 3n }])
})

test("a batch is extended only directly after its own stream's frame", async () => {
  const v = volume()
  const { rootInode } = v.driver
  const file = await v.file(rootInode, "file")
  const watch = v.watch(rootInode)
  const stream = Symbol("stream")
  await v.written(file, stream)
  await v.written(file, Symbol("other stream"))
  await v.written(file, stream)
  // A change this watch never sees still separates two frames.
  await v.created(99n, { parent: 98n, name: "unseen" })
  await v.written(file, stream)
  v.manager.emitDurableForDriver(v.driver, {
    kind: "durable",
    volume: v.driver.volumeId,
    commit: 1n,
    throughMutation: 5n,
  })
  await v.written(file, stream)
  const batches = await take(watch, 6)
  expect(batches.map((batch) => (batch.kind === "changes" ? batch.mutation : batch.kind))).toEqual([
    1n,
    2n,
    3n,
    5n,
    "durable",
    6n,
  ])
})

test("a frame that a waiting reader answers the one before with is a batch of its own", async () => {
  const v = volume()
  const { rootInode } = v.driver
  const file = await v.file(rootInode, "file")
  const stream = Symbol("stream")
  const watch = v.watch(rootInode, { maxQueuedBatches: 1 })
  const answered = watch.iterable[Symbol.asyncIterator]()
    .next()
    .then(async ({ value }) => {
      await v.written(file, stream)
      return value
    })
  await v.written(file, stream)
  expect(await answered).toMatchObject({ kind: "changes", mutation: 1n })
  // The answer is unread, so the stream's next frame extends it.
  await v.written(file, stream)
  expect(await take(watch, 1)).toMatchObject([{ kind: "changes", mutation: 3n }])
})

test("a batch read while its extending frame is looking up parents is not delivered again", async () => {
  const v = volume()
  const { rootInode } = v.driver
  const file = await v.file(rootInode, "file")
  const watch = v.watch(rootInode)
  const stream = Symbol("stream")
  await v.written(file, stream)
  // A watch without an unread batch makes the next frame look its parents up.
  const late = v.watch(rootInode)
  const { promise: held, resolve: release } = Promise.withResolvers<void>()
  v.driver.hold = held
  const extending = v.written(file, stream)
  expect(await take(watch, 1)).toMatchObject([{ mutation: 2n }])
  release()
  await extending
  expect(await take(late, 1)).toMatchObject([{ mutation: 2n }])
  await v.written(file)
  expect(await take(watch, 1)).toMatchObject([{ mutation: 3n }])
})

/** Small enough that one change with a `LONG` name overflows a watch by itself. */
const TIGHT = { maxQueuedBytes: 256 }
const LONG = "n".repeat(250)

for (const cause of ["an oversized batch", "a failed parent lookup"])
  test(`${cause} is reported again after the last overflow was read`, async () => {
    const v = volume()
    const { rootInode } = v.driver
    const file = await v.file(rootInode, "file")
    const overflow = async () => {
      if (cause === "an oversized batch") return v.created(file, { parent: rootInode, name: LONG })
      v.driver.failLookups = true
      await v.written(file)
      v.driver.failLookups = false
    }
    const watch = v.watch(rootInode, TIGHT)
    for (let round = 0; round < 3; round++) {
      await overflow()
      expect((await take(watch, 1)).map(describe)).toEqual(["gap overflow"])
    }
    await overflow()
    await v.written(file)
    expect((await take(watch, 2)).map(describe)).toEqual(["gap overflow", "modify file"])
  })

test("overflows share one notice until it is read", async () => {
  const v = volume()
  const { rootInode } = v.driver
  const file = await v.file(rootInode, "file")
  const oversized = () => v.created(file, { parent: rootInode, name: LONG })
  const watch = v.watch(rootInode, TIGHT)
  await oversized()
  await oversized()
  await v.written(file)
  // The change queued behind the unread notice is dropped with it and covered by the new one.
  await oversized()
  await oversized()
  await v.created(file, { parent: rootInode, name: "later" })
  expect((await take(watch, 2)).map(describe)).toEqual(["gap overflow", "create later"])
  await v.written(file)
  expect((await take(watch, 1)).map(describe)).toEqual(["modify file"])
})

test("each watch hears of the overflows since its own last read", async () => {
  const v = volume()
  const { rootInode } = v.driver
  const file = await v.file(rootInode, "file")
  const oversized = () => v.created(file, { parent: rootInode, name: LONG })
  const log: string[] = []
  const caughtUp = v.watch(rootInode, TIGHT)
  const behind = v.watch(rootInode, TIGHT)
  follow(v.watch(rootInode, TIGHT), "waiting", log)
  const roomy = v.watch(rootInode)
  await oversized()
  expect((await take(caughtUp, 1)).map(describe)).toEqual(["gap overflow"])
  const late = v.watch(rootInode, TIGHT)
  await oversized()
  await v.written(file)
  expect((await take(caughtUp, 2)).map(describe)).toEqual(["gap overflow", "modify file"])
  expect((await take(behind, 2)).map(describe)).toEqual(["gap overflow", "modify file"])
  expect((await take(late, 2)).map(describe)).toEqual(["gap overflow", "modify file"])
  expect((await take(roomy, 3)).map(describe)).toEqual([
    `create ${LONG}`,
    `create ${LONG}`,
    "modify file",
  ])
  await settle()
  expect(log).toEqual(["waiting: gap overflow", "waiting: gap overflow", "waiting: modify file"])
})

test("an overflow handed to a waiting reader does not stand in for the next one", async () => {
  const v = volume()
  const { rootInode } = v.driver
  const file = await v.file(rootInode, "file")
  const oversized = () => v.created(file, { parent: rootInode, name: LONG })
  const watch = v.watch(rootInode, TIGHT)
  await oversized()
  expect((await take(watch, 1)).map(describe)).toEqual(["gap overflow"])
  const waiting = watch.iterable[Symbol.asyncIterator]().next()
  await oversized()
  expect((await waiting).value).toEqual({ kind: "gap", reason: "overflow" })
  await oversized()
  await v.written(file)
  expect((await take(watch, 2)).map(describe)).toEqual(["gap overflow", "modify file"])
})

test("a watch is already retired when a waiting reader gets its terminal gap", async () => {
  const v = volume()
  const watch = v.watch(v.driver.rootInode)
  const iterator = watch.iterable[Symbol.asyncIterator]()
  const read = iterator.next().then((result) => {
    const open = v.manager.size
    watch.close()
    return { result, open }
  })
  const after = iterator.next()
  v.manager.invalidateMount("source", "replaced")
  expect(await read).toEqual({
    result: { done: false, value: { kind: "gap", reason: "replaced" } },
    open: 0,
  })
  expect(await after).toEqual({ done: true, value: undefined })
  expect(await iterator.next()).toEqual({ done: true, value: undefined })
})

test("closing a watch from its disposal keeps the unread terminal gap", async () => {
  const v = volume()
  const watch: Opened = v.watch(v.driver.rootInode, { onDispose: () => watch.close() })
  v.manager.invalidateMount("source", "replaced")
  const iterator = watch.iterable[Symbol.asyncIterator]()
  expect(await iterator.next()).toEqual({ done: false, value: { kind: "gap", reason: "replaced" } })
  expect(await iterator.next()).toEqual({ done: true, value: undefined })
})

test("watches hear one change in the order they were opened", async () => {
  const v = volume()
  const { rootInode } = v.driver
  const folder = await v.folder(rootInode, "folder")
  const file = await v.file(folder, "file")
  const log: string[] = []
  const kinds: readonly (readonly [string, InodeId, Partial<WatchSubscriptionOptions>])[] = [
    ["folder", folder, {}],
    ["inode", file, { target: "inode" }],
    ["recursive", rootInode, { recursive: true }],
  ]
  const labels = [0, 1, 2, 1, 0, 2, 2, 1, 0].map((kind, index) => {
    const [label, inode, options] = kinds[kind]!
    follow(v.watch(inode, options), `${label} ${index}`, log)
    return `${label} ${index}`
  })
  const heard = () => log.splice(0).map((line) => line.split(":")[0]!)
  await v.written(file)
  await settle()
  expect(heard()).toEqual(labels)
  await v.created(file, { parent: folder, name: "file" })
  await settle()
  expect(heard()).toEqual(labels)
})

test("overlapping changes reach each watch in commit order", async () => {
  const v = volume()
  const { rootInode } = v.driver
  const folder = await v.folder(rootInode, "folder")
  const deep = await v.folder(folder, "deep")
  const seen = { above: [] as string[], folder: [] as string[], inode: [] as string[] }
  // Its climbs from `deep` keep the first change busy while the second reaches fewer watches.
  follow(v.watch(rootInode, { recursive: true }), "above", seen.above)
  follow(v.watch(folder), "folder", seen.folder)
  follow(v.watch(deep, { target: "inode" }), "inode", seen.inode)
  await Promise.all([
    v.renamed(deep, { parent: deep, name: "x" }, { parent: folder, name: "first" }),
    v.renamed(deep, { parent: 98n, name: "unseen" }, { parent: folder, name: "second" }),
    v.created(deep, { parent: folder, name: "third" }),
  ])
  await settle()
  expect(seen.folder).toEqual([
    "folder: create first",
    "folder: create second",
    "folder: create third",
  ])
  expect(seen.inode).toEqual(["inode: rename .", "inode: rename .", "inode: create ."])
  expect(seen.above).toEqual([
    "above: rename folder/deep/x -> folder/first",
    "above: create folder/second",
    "above: create folder/third",
  ])
})

const OWNER = Symbol("owner")
const ENDINGS: Readonly<Record<string, (v: Volume, watch: Opened, abort: () => void) => void>> = {
  close: (_, watch) => watch.close(),
  abort: (_v, _watch, abort) => abort(),
  "owner close": (v) => v.manager.closeOwner(OWNER),
  "owner expiry": (v) => v.manager.expireOwner(OWNER, "replaced"),
  "mount invalidation": (v) => v.manager.invalidateMount("doomed", "reopened"),
}
for (const [ending, end] of Object.entries(ENDINGS))
  test(`${ending} removes every kind of watch and spares its neighbours`, async () => {
    const v = volume()
    const { rootInode } = v.driver
    const file = await v.file(rootInode, "file")
    const stream = Symbol("stream")
    const kinds: readonly (readonly [InodeId, Partial<WatchSubscriptionOptions>])[] = [
      [rootInode, {}],
      [rootInode, { recursive: true }],
      [file, { target: "inode" }],
    ]
    const kept: string[] = []
    let disposed = 0
    for (const [inode, options] of kinds) {
      const controller = new AbortController()
      const watch = v.watch(inode, {
        ...options,
        mountId: "doomed",
        ownerToken: OWNER,
        signal: controller.signal,
        onDispose: () => void disposed++,
      })
      follow(v.watch(inode, options), "kept", kept)
      await v.written(file, stream)
      end(v, watch, () => controller.abort())
      await v.written(file, stream)
    }
    expect(disposed).toBe(3)
    expect(v.manager.size).toBe(3)
    await settle()
    kept.length = 0
    await v.written(file)
    await settle()
    expect(kept).toEqual(["kept: modify file", "kept: modify file", "kept: modify ."])
  })

test("a watch opened with an aborted signal is never filed", async () => {
  const v = volume()
  const log: string[] = []
  follow(v.watch(v.driver.rootInode, { signal: AbortSignal.abort() }), "aborted", log)
  expect(v.manager.size).toBe(0)
  await v.written(v.driver.rootInode)
  await settle()
  expect(v.driver.linkLookups).toBe(0)
  expect(log).toEqual(["aborted: end"])
})

test("a durable watermark reaches every watch of its volume and no other volume's", async () => {
  const v = volume()
  const other = new ProbedTmpfs()
  const log: string[] = []
  follow(v.watch(v.driver.rootInode), "folder", log)
  follow(v.watch(5n, { target: "inode" }), "inode", log)
  follow(v.watch(other.rootInode, { driver: other }), "other volume", log)
  follow(v.watch(7n, { recursive: true }), "recursive", log)
  expect(v.manager.size).toBe(4)
  v.manager.emitDurableForDriver(v.driver, {
    kind: "durable",
    volume: v.driver.volumeId,
    commit: 1n,
    throughMutation: 1n,
  })
  await settle()
  expect(log).toEqual(["folder: durable", "inode: durable", "recursive: durable"])
})

test("the index forgets a deleted watch everywhere and keeps the one beside it", () => {
  const index = new WatchIndex<IndexedWatch>()
  const reached = () => index.reachedBy(new Set([2n]), new Set([1n]))
  const path = { rootInode: 1n, inodeTarget: false, recursive: false }
  const kinds: readonly IndexedWatch[] = [
    path,
    { ...path, recursive: true },
    { rootInode: 2n, inodeTarget: true, recursive: false },
    // An identity watch has nothing below it, so it is filed by inode even when asked to recurse.
    { rootInode: 2n, inodeTarget: true, recursive: true },
  ]
  for (const kind of kinds) {
    const doomed = { ...kind }
    const kept = { ...kind }
    index.add(doomed)
    index.add(kept)
    expect(reached()).toEqual([doomed, kept])
    expect(index.reachedAnywhere(new Set([2n]))).toEqual([doomed, kept])
    expect(index.pathWatches).toBe(kind.inodeTarget ? 0 : 2)
    index.delete(doomed)
    index.delete(doomed)
    expect(reached()).toEqual([kept])
    expect(reached()[0]).toBe(kept)
    expect(index.pathWatches).toBe(kind.inodeTarget ? 0 : 1)
    index.delete(kept)
    expect(reached()).toEqual([])
    expect(index.pathWatches).toBe(0)
    expect(index.all.size).toBe(0)
  }
})
