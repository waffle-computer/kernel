import { describe, expect, test } from "bun:test"
import { encodePathBytes } from "../core/path-bytes.js"
import { probeAt } from "../vfs/engine-wasi-ops.js"
import type { VfsEngine } from "../vfs/engine.js"
import { Errno } from "../vfs/errno.js"
import { ProbeStatus } from "../vfs/transport/lane-layout.js"
import { rejection } from "./fixtures/catalog-mount-harness.js"
import { linkChain, watchedEngine } from "./fixtures/watched-volume.js"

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
