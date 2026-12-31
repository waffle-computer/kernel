/** Replies to a Worker that finishes an earlier step after giving up its open file. */
import { expect, test } from "bun:test"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { Access, EBADF, EIO, Whence } from "../../../kernel/abi/wire.ts"
import { Answer, Step } from "../../../kernel/core/shared-numbers.ts"
import { pageOn } from "../apps/page.ts"
import { bootWith } from "../check.ts"
import { exited } from "../../../kernel/tables/layout.ts"
import { startErrnoOf } from "../../../kernel/abi/child-status.ts"
import { Unfinished } from "../../../kernel/worker/task/unfinished.ts"
import { isInRust } from "../core/files.ts"
import { endProcess, forkProcess } from "../processes.ts"
import { openFiles, sceneOf } from "../scene.ts"
import { AT_CWD } from "../world.ts"
import { build } from "./module.ts"

const inRust = test.skipIf(!isInRust())
const PATH = "/file"

inRust("finishing a child's FIFO open after its file was released gives EBADF", async () => {
  const scene = await sceneOf(await bootWith([], () => ""))
  const { kernel, root, seat } = scene
  const core = kernel.core!
  expect(root.mkfifo(PATH, 0o600)).toBe(0)
  const before = openFiles(scene)
  const parent = seat.proc.slot
  const child = forkProcess(kernel, parent)
  expect(child).toBeGreaterThanOrEqual(0)
  const by = new Unfinished(parent)
  const how = { flags: 0, access: Access.READ, follow: true, fdFlags: 0, mode: 0 }
  expect(core.open(child, PATH, how, by)).toBe(BLOCK)
  expect(by.half).toBeDefined()
  core.releaseFiles(child)
  expect(core.open(child, PATH, how, by)).toBe(-EBADF)
  expect(by.half).toBeUndefined()
  core.releaseFiles(parent)
  endProcess(kernel, child, 0)
  expect(openFiles(scene)).toBe(before)
})

inRust(
  "a short read returns only an unchanged position and leaves a replacement pipe alone",
  async () => {
    const { kernel, root, seat, by } = await sceneOf(await bootWith([], () => ""))
    const core = kernel.core!
    const leave = core.kernel.leave_position
    if (typeof leave !== "function") throw new Error("missing leave_position")
    const task = seat.proc
    root.put(PATH, new Uint8Array(8), 0o600)
    const fd = by.open(task, AT_CWD, PATH, true, 0, Access.READ, 0, 0)
    expect(fd).toBeGreaterThanOrEqual(0)
    const shorten = () => leave(core.caller(task.slot), fd, 8, 3, Step.LATER)
    expect(by.seek(task, fd, 8, Whence.SET)).toBe(8)
    expect(shorten()).toBe(Answer.DONE)
    expect(by.seek(task, fd, 0, Whence.CUR)).toBe(3)
    expect(by.seek(task, fd, 6, Whence.SET)).toBe(6)
    expect(shorten()).toBe(Answer.DONE)
    expect(by.seek(task, fd, 0, Whence.CUR)).toBe(6)
    const [read, write] = by.pipe(task)
    expect(by.dup(task, read, fd, true, false)).toBe(fd)
    expect(by.write(task, write, Uint8Array.of(7))).toBe(1)
    expect(shorten()).toBe(Answer.DONE)
    const byte = new Uint8Array(1)
    expect(by.read(task, fd, byte)).toBe(1)
    expect(byte[0]).toBe(7)
    for (const end of [read, write, fd]) expect(by.close(task, end)).toBe(0)
  },
)

for (const step of ["find_program", "open_program", "read_program"] as const)
  inRust(`a missing ${step} reply fails this start and frees its file`, async () => {
    const host = await bootWith([], () => "")
    const scene = await sceneOf(host)
    const page = await pageOn(host)
    const bytes = build({ functions: [{ code: [], export: "_start" }], pages: 1 })
    scene.root.put(PATH, bytes, 0o755)
    const before = openFiles(scene)
    const core = host.core!
    const locked = core.locked.bind(core)
    const lockedWithParts = core.lockedWithParts.bind(core)
    let isMissing = false
    const isNext = (name: string): boolean => !isMissing && name === step && (isMissing = true)
    core.locked = (name, ...given) => (isNext(name) ? Answer.NOT_HERE : locked(name, ...given))
    // A program can be in a file that others have mapped.
    core.lockedWithParts = (name, ...given) =>
      isNext(name) ? Answer.NOT_HERE : lockedWithParts(name, ...given)
    const first = page.start(PATH)
    const [pid, status] = await page.ended()
    expect([pid, startErrnoOf(status), isMissing]).toEqual([first, EIO, true])
    expect(openFiles(scene)).toBe(before)
    const next = page.start(PATH)
    expect(await page.ended()).toEqual([next, exited(0)])
    expect(openFiles(scene)).toBe(before)
  })
