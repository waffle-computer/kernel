import { afterAll, expect, test } from "bun:test"
import { End } from "../../../kernel/page/own/rooted/walk.ts"
import { Errno, USER } from "../../../kernel/tables/layout.ts"
import { InodeField } from "../../../kernel/tables/store.ts"
import { newStat, ROOT_INO, Errno as StoreErrno } from "../../../kernel/tables/files.ts"
import { Rights } from "../core/expected-rights.ts"
import { Walk } from "../core/expected-walk.ts"
import { PathRows } from "../core/path-rows.ts"
import { startAt } from "../core/rooted-starts.ts"
import { chooseForFile } from "../scene.ts"
import { LONG, makeWorld } from "../world.ts"

await chooseForFile(afterAll)

test("the reference walk follows a long name and link and reads the new target after a move", () => {
  const world = makeWorld()
  const { root } = world
  const rows = new PathRows(world)
  const walk = new Walk(rows)
  const start = startAt(rows.look("/", true))
  root.mkdir(`/top/${LONG}`)
  root.symlink(`/top/${LONG}`, "/through")
  expect(walk.to(start, "/through", End.ITSELF)).toBe(0)
  expect(walk.target()).toBe(root.readlink("/through"))
  expect(walk.to(start, "/through", End.FILE)).toBe(0)
  expect(walk.place()).toBe(`/top/${LONG}`)
  expect(walk.found.ino).toBe(root.look("/through").ino)
  const before = walk.found.ino
  expect(root.rename(`/top/${LONG}`, "/top/old")).toBe(0)
  expect(walk.place()).toBe("/top/old")
  expect(walk.to(start, "/through", End.FILE)).toBe(0)
  expect(walk.isThere).toBe(false)
  root.mkdir(`/top/${LONG}`)
  expect(walk.to(start, "/through", End.FILE)).toBe(0)
  expect(walk.found.ino).not.toBe(before)
  expect(walk.found.ino).toBe(root.look("/through").ino)
})

test("the reference walk distinguishes a mounted root from its covered directory", () => {
  const world = makeWorld()
  const rows = new PathRows(world)
  const walk = new Walk(rows)
  const { root } = world
  const start = startAt(rows.look("/", true))
  root.mkdir("/mount")
  const covered = rows.look("/mount", true)
  root.mount("/mount")
  expect(walk.to(start, "/mount", End.FILE)).toBe(-StoreErrno.XDEV)
  expect(walk.to(start, "/mount", End.NAME)).toBe(-Errno.BUSY)
  expect(rows.stat(ROOT_INO, "mount", false, walk.found)).toBe(0)
  expect(walk.found.row).toBe(world.rowOf("/mount"))
  expect(walk.found.row).not.toBe(covered.row)
  expect(walk.place()).toBe("/mount")
})

test("the reference walk checks search rights in the parent and distinguishes the owner of a name", () => {
  const world = makeWorld()
  const rows = new PathRows(world)
  const { root } = world
  const rights = new Rights(rows.asRoot)
  root.mkdir("/closed", 0o700)
  root.mkdir("/shared", 0o777)
  root.put("/closed/one", Uint8Array.of(1))
  expect(root.link("/closed/one", "/shared/two")).toBe(0)
  expect(rights.at(["/shared/two"])).toBe(0)
  expect(rights.toChange("/shared/two")).toBe(USER)
  expect(rights.toChange("/closed/one")).toBe(0)
  const parent = world.rowOf("/closed")
  rows.actFor(USER, USER)
  expect(rows.stat(parent, "one", false, newStat())).toBe(-Errno.ACCES)
  root.give("/closed", { uid: USER, gid: USER })
  expect(rows.stat(parent, "one", false, newStat())).toBe(0)
})

test("a missing name cannot be confirmed until the disk has supplied the directory", () => {
  const world = makeWorld()
  const rows = new PathRows(world)
  const directory = world.rowOf("/open")
  const look = () => rows.stat(directory, "none", false, newStat())
  expect(look()).toBe(-Errno.NOENT)
  world.store[world.at.inode + directory * InodeField.WORDS + InodeField.ABSENT] = 1
  expect(look).toThrow("not loaded")
})
