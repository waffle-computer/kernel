import { describe, expect, spyOn, test } from "bun:test"
import { encodePathBytes } from "../core/path-bytes.js"
import { probeAt } from "../vfs/engine-wasi-ops.js"
import type { VfsEngine } from "../vfs/engine.js"
import { Errno } from "../vfs/errno.js"
import { NestedWalks } from "../vfs/shared/nested-walks.js"
import { ProbeStatus } from "../vfs/transport/lane-layout.js"
import { MutationKind, ROOT_CALLER } from "../vfs/types.js"
import { rejection } from "./fixtures/catalog-mount-harness.js"
import { linkChain, watchedEngine, type WatchedVolume } from "./fixtures/watched-volume.js"

const LOOKUP_LIMIT = 50_000
const LINKS = 10
const STEPS_PER_LINK = 100
const DIRECTORIES = 100

async function longLinks(end: string) {
  const watched = await watchedEngine()
  watched.volume.limit = LOOKUP_LIMIT
  await watched.root.mkdir("d")
  await linkChain(watched.root, LINKS, STEPS_PER_LINK, end)
  return watched
}

async function probeStatus(engine: VfsEngine, path: string): Promise<number> {
  const { statuses } = await probeAt(engine, [encodePathBytes(path)], "file", {
    allowAbsolute: true,
  })
  return statuses[0]!
}

describe("a probe for a missing path costs one walk of it", () => {
  test.each([
    ["a missing directory", "gone/name", ProbeStatus.ENOENT],
    ["a missing name", "gone", ProbeStatus.ENOENT],
    ["a served file in the root's missing /etc", "etc/hosts", ProbeStatus.FILE],
  ])("%s behind long links", async (_what, end, status) => {
    const { volume, engine, root } = await longLinks(end)
    const oneWalk = await volume.lookupsOf(() => rejection(engine.statPath("/hop0")))
    expect(oneWalk).toBeGreaterThan(LINKS * STEPS_PER_LINK)
    const probed = await volume.lookupsOf(async () =>
      expect(await probeStatus(engine, "/hop0")).toBe(status),
    )
    expect(probed).toBe(oneWalk)
    await root.close()
  })

  test("short paths, and a served file in a real /etc for one more walk of /etc", async () => {
    const { volume, engine, root } = await watchedEngine()
    const cost = (path: string) => volume.lookupsOf(() => probeStatus(engine, path))
    await root.mkdir("work/src", { recursive: true })
    expect(await cost("/etc/hosts")).toBe(1)
    expect(await cost("/work/none/name")).toBe(2)
    expect(await cost("/work/src/name")).toBe(3)
    await root.mkdir("etc")
    expect(await cost("/etc/none")).toBe(2)
    expect(await cost("/etc/hosts")).toBe(3)
    await root.close()
  })
})

describe("one probe of many paths", () => {
  const PATHS = 64
  const NAMES_IN_LONGEST_PATH = 2_048
  const probe = (engine: VfsEngine, paths: readonly string[]) =>
    probeAt(engine, paths.map(encodePathBytes), "file", { allowAbsolute: true })

  test.each([
    ["on the paths", "/hop0"],
    ["to /etc, where a served file could be", "/d/hosts"],
    ["to /etc, where the virtual localtime could be", "/d/localtime"],
  ])("ends with ELOOP when links expand too far: %s", async (_where, path) => {
    const { volume, engine, root } = await watchedEngine()
    volume.limit = 4 * PATHS * NAMES_IN_LONGEST_PATH
    await root.mkdir("d")
    await linkChain(root, 38, 400, "gone")
    await root.symlink("hop0", "etc")
    const onePath = await volume.lookupsOf(() => probe(engine, [path]))
    expect(onePath).toBeGreaterThan(38 * 400)
    const all = Array.from({ length: PATHS }, () => path)
    const lookups = await volume.lookupsOf(async () =>
      expect(await rejection(probe(engine, all))).toMatchObject({ errno: Errno.ELOOP }),
    )
    // Each `d/..` is two names and one lookup.
    expect(lookups).toBeLessThan((PATHS * NAMES_IN_LONGEST_PATH) / 2 + 2 * onePath)
    await root.close()
  })

  const longest = (name: string) => "./".repeat(NAMES_IN_LONGEST_PATH - 1) + name

  test("answers the longest paths there can be when no links are on them", async () => {
    const { engine, root } = await watchedEngine()
    await (await root.open("f", { access: "write", create: true })).close()
    const paths = Array.from({ length: PATHS }, (_, at) => longest(at === PATHS - 1 ? "f" : "x"))
    expect((await probe(engine, paths)).index).toBe(PATHS - 1)
    await root.close()
  })

  test("finishes the path that goes over the limit, and refuses the next one", async () => {
    const { engine, root } = await watchedEngine()
    await (await root.open("found", { access: "write", create: true })).close()
    await root.symlink("found", "f")
    const paths = Array.from({ length: PATHS - 1 }, () => longest("x"))
    const over = longest("f")
    expect((await probe(engine, paths.concat(over))).index).toBe(PATHS - 1)
    await root.symlink("none", "g")
    const missed = paths.concat(longest("g"))
    expect((await probe(engine, missed)).index).toBe(-1)
    // One path more than a request may hold, so the check before it can be seen.
    expect(await rejection(probe(engine, missed.concat("found")))).toMatchObject({
      errno: Errno.ELOOP,
    })
    await root.close()
  })
})

describe("a recursive mkdir finds /etc once, not once per directory", () => {
  /** A few lookups for each new directory, on top of finding `/etc` once. */
  const allowed = (etcCost: number) => etcCost + 4 * DIRECTORIES

  test("when the new directories have the name of a virtual file there", async () => {
    const { volume, engine, root } = await longLinks("image/etc")
    await root.mkdir("image/etc", { recursive: true })
    await root.symlink("hop0", "etc")
    const etcCost = await volume.lookupsOf(() => engine.statPath("/etc"))
    const path = "localtime/".repeat(DIRECTORIES)
    const created = await volume.lookupsOf(() => root.mkdir(path, { recursive: true }))
    expect(created).toBeLessThan(allowed(etcCost))
    await root.close()
  })

  test("when each of them is the next one the /etc link needs", async () => {
    const target = `image/${"localtime/".repeat(DIRECTORIES)}`
    const { volume, engine, root } = await longLinks(`${target}etc`)
    await root.mkdir("image")
    await root.symlink("hop0", "etc")
    const etcCost = await volume.lookupsOf(() => rejection(engine.statPath("/etc")))
    const created = await volume.lookupsOf(() => root.mkdir(target, { recursive: true }))
    expect(created).toBeLessThan(allowed(etcCost))
    // The walk that reaches the end of the link knows it is in /etc.
    expect(
      await rejection(root.mkdir(`${target}etc/localtime`, { recursive: true })),
    ).toMatchObject({ errno: Errno.EEXIST })
    await root.close()
  })
})

test("a walk that goes on after a created directory still follows at most 40 links", async () => {
  const { root } = await watchedEngine()
  // The first `localtime` asks for /etc while `one` is missing, and the second goes on from there.
  const path = "first/localtime/../../one/../real/localtime"
  await root.symlink("one/../next0", "etc")
  await root.mkdir("real")
  for (let hop = 0; hop < 39; hop++) await root.symlink(`next${hop + 1}`, `next${hop}`)
  // With `etc` itself that makes 41 links, so `real` is not /etc and takes the name.
  await root.symlink("real", "next39")
  await root.mkdir(path, { recursive: true })
  for (const name of ["real/localtime", "one"]) await root.rmdir(name)
  await root.unlink("next38")
  await root.symlink("real", "next38")
  await root.rmdir("first/localtime")
  expect(await rejection(root.mkdir(path, { recursive: true }))).toMatchObject({
    errno: Errno.EEXIST,
  })
  await root.close()
})

/** Counts how often nested walks read a name they have left to walk, copies and moves included. */
function countReadsOfNamesLeft() {
  const counted = { reads: 0, resumed: 0 }
  const seen = new WeakSet<readonly Uint8Array[]>()
  const count = (rest: Uint8Array[]): Uint8Array[] => {
    if (seen.has(rest)) return rest
    const watched = new Proxy(rest, {
      get(names, key, receiver) {
        if (typeof key === "string" && /^\d+$/.test(key)) counted.reads += 1
        return Reflect.get(names, key, receiver)
      },
    })
    seen.add(watched)
    return watched
  }
  const { resolve } = NestedWalks.prototype
  const spy = spyOn(NestedWalks.prototype, "resolve").mockImplementation(function (
    this: NestedWalks,
    path,
    caller,
    walk,
  ) {
    return resolve.call(this, path, caller, (from, onMissing) => {
      if (from) counted.resumed += 1
      return walk(from, (stop) => onMissing({ ...stop, rest: count(stop.rest) }))
    })
  })
  return { counted, restore: () => spy.mockRestore() }
}

test.each([
  ["when no new directory is on the way to /etc", "elsewhere/"],
  ["when each new directory is the next one on the way to /etc", ""],
])("going on with the search for /etc leaves the names after it alone, %s", async (_when, at) => {
  const { root } = await watchedEngine()
  // The first missing name comes before all the dots.
  await root.symlink(`image/${"localtime/".repeat(DIRECTORIES)}${"./".repeat(1_000)}etc`, "etc")
  await root.mkdir(`${at}image`, { recursive: true })
  const { counted, restore } = countReadsOfNamesLeft()
  try {
    await root.mkdir(`${at}image/${"localtime/".repeat(DIRECTORIES)}`, { recursive: true })
  } finally {
    restore()
  }
  expect(counted.resumed).toBeGreaterThanOrEqual(DIRECTORIES - 1)
  expect(counted.reads).toBeLessThan(4 * DIRECTORIES)
  await root.close()
})

describe("a search for /etc that went on and then has to start over", () => {
  /** Swaps `to` for `from` in the root, below the engine, which holds its mutation lock here. */
  const replace = (volume: WatchedVolume, from: string, to: string) =>
    volume.apply(ROOT_CALLER, {
      kind: MutationKind.RENAME,
      fromParent: volume.rootInode,
      fromName: encodePathBytes(from),
      toParent: volume.rootInode,
      toName: encodePathBytes(to),
      noReplace: false,
      exchange: false,
    })

  test("walks all of its path again", async () => {
    const { volume, root } = await watchedEngine()
    await root.symlink("one/../turn", "etc")
    await root.mkdir("real")
    await root.symlink("real", "turn")
    await root.symlink("real", "other")
    let turns = 0
    volume.afterLookup = async (name) => {
      if (name !== "turn") return
      turns += 1
      // The walk now holds a link that is gone, with no names left after it.
      if (turns === 1) await replace(volume, "other", "turn")
    }
    // The first `localtime` asks for /etc while `one` is missing, and the second goes on from there.
    const made = root.mkdir("first/localtime/../../one/../real/localtime", { recursive: true })
    expect(await rejection(made)).toMatchObject({ errno: Errno.EEXIST })
    expect(turns).toBe(2)
    await root.close()
  })

  test("does so when the directory it stopped in is gone", async () => {
    const { volume, root } = await watchedEngine()
    await root.symlink("hold/one", "etc")
    for (const name of ["real", "hold", "ready"]) await root.mkdir(name)
    await root.symlink("../real", "ready/one")
    let replaced = false
    volume.afterLookup = async (name) => {
      if (name !== "real" || replaced) return
      replaced = true
      await replace(volume, "ready", "hold")
    }
    const made = root.mkdir("first/localtime/../../real/localtime", { recursive: true })
    expect(await rejection(made)).toMatchObject({ errno: Errno.EEXIST })
    expect(replaced).toBe(true)
    await root.close()
  })
})
