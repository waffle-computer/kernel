import { afterAll, expect, test } from "bun:test"
import { makePart } from "../../kernel/core/making-in-rust.ts"
import { Making, partsOf } from "../../kernel/core/making.ts"
import { ActsAs } from "../../kernel/core/shared-numbers.ts"
import { Errno, OpenFlag, SOURCE_WORDS } from "../../kernel/tables/files.ts"
import { Head, PAGE } from "../../kernel/tables/store.ts"
import { Core } from "../kernel/core/builds.ts"
import { TimedCore } from "../kernel/core/checked.ts"
import { OwnPage } from "../kernel/core/own-page.ts"
import { queueClose } from "../kernel/core/queued-close.ts"
import { chooseForFile } from "../kernel/scene.ts"
import { broken, makeWorld } from "../kernel/world.ts"
import { sourceOf } from "./elsewhere.ts"

const core = await chooseForFile(afterAll)
const inRust = test.skipIf(core === Core.TYPESCRIPT)
const ROWS = 256
const HALF = ROWS / 2
const DIR = "/open"
const GONE = DIR + "/gone"
const NEW = DIR + "/new"
const BESIDE = { acts: ActsAs.Itself } as const
const FLAGS = OpenFlag.WRITE | OpenFlag.CREAT

function mounted(): OwnPage {
  const world = makeWorld(true, 256, 32, ROWS)
  world.root.mount(DIR)
  return new OwnPage(world)
}

inRust("creation follows a long link again after a queued close returns the last inode", () => {
  const page = mounted()
  const { world, rust } = page
  const link = DIR + "/" + "a".repeat(90)
  world.root.symlink(NEW, link)
  const handle = rust.open(GONE, FLAGS, 0o644, BESIDE)!
  expect(handle).toBeGreaterThan(0)
  for (let i = 3; i < HALF; i++) world.root.mkdir(DIR + "/" + i)
  expect(world.store[Head.MEMORY_INODES]).toBe(HALF)
  expect(world.root.unlink(GONE)).toBe(0)
  const create = () => rust.open(link, FLAGS, 0o644, BESIDE)
  expect(create()).toBe(-Errno.NOSPC)
  queueClose(page, handle)
  const made = create()!
  expect(made).toBeGreaterThan(0)
  expect(rust.close(made)).toBe(0)
  expect(world.root.look(NEW).ino).toBe(world.root.look(link).ino)
  expect(world.store[Head.MEMORY_INODES]).toBe(HALF)
  expect(broken(world)).toEqual([])
})

inRust("a list retries only the order that needed the last inode", () => {
  const page = mounted()
  const { world, rust } = page
  const { core } = world.kernel
  if (!(core instanceof TimedCore)) throw new Error("no clock for the list")
  const handle = rust.open(GONE, FLAGS, 0o644, BESIDE)!
  expect(handle).toBeGreaterThan(0)
  for (let i = 2; i < HALF; i++) world.root.mkdir(DIR + "/" + i)
  expect(world.root.unlink(GONE)).toBe(0)
  queueClose(page, handle)
  const [part] = partsOf([
    { kind: Making.ATTRIBUTES, path: DIR, mode: 0o711 },
    { kind: Making.DIRECTORY, path: NEW },
  ])
  // Change the completed order while the failed creation gives up the lock.
  core.afterFirstStep(() => {
    expect(page.factsOf(DIR).mode).toBe(0o711)
    expect(rust.chmod(DIR, 0o700, BESIDE) === 0).toBe(true)
  })
  expect(makePart(core, part!)).toEqual({ answer: 0, at: part!.bytes.length })
  expect(core.beforeTime).toBeUndefined()
  expect(page.factsOf(DIR).mode).toBe(0o700)
  expect(world.root.isThere(NEW)).toBe(true)
  expect(world.store[Head.MEMORY_INODES]).toBe(HALF)
  expect(broken(world)).toEqual([])
})

inRust.each([false, true])(
  "reuse a queued source row for a link or image (replacement %p)",
  (replace) => {
    const page = mounted()
    const { world, rust } = page
    const { root, at, store: w } = world
    const source = new Int32Array(SOURCE_WORDS).fill(12)
    const image = { kind: Making.LATER, mode: 0o755, size: PAGE, source, isOfImage: true } as const
    world.make([{ ...image, path: GONE }])
    const handle = rust.hold(world.rowOf(GONE), source)!
    expect(handle).toBeGreaterThan(0)
    const file = DIR + "/file"
    root.put(file, new Uint8Array(0))
    if (replace) world.make([{ ...image, path: NEW }])
    const target = "short"
    const next = new Int32Array(SOURCE_WORDS).fill(13)
    const make = () =>
      replace
        ? world.tryMaking({ ...image, source: next, path: NEW })
        : world.tryMaking({ kind: Making.LINK, path: NEW, target })
    for (let i = w[Head.MEMORY_SLOTS]!; i < ROWS; i++) {
      expect(root.link(file, DIR + "/" + i)).toBe(0)
    }
    expect(world.root.unlink(GONE)).toBe(0)
    if (replace) expect(root.link(file, DIR + "/last")).toBe(0)
    expect(make()).toBe(-Errno.NOSPC)
    queueClose(page, handle)
    expect(make()).toBe(0)
    if (replace) expect(sourceOf({ at, w }, world.rowOf(NEW))).toEqual(next)
    else expect(root.readlink(NEW)).toBe(target)
    expect(w[Head.DYING]).toBe(0)
    expect(broken(world)).toEqual([])
  },
)
