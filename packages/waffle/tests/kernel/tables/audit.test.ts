import { afterAll, expect, test } from "bun:test"
import { F, FILE_BASE, G, M, MEMORY_BASE, P, PROC_BASE } from "../../../kernel/tables/layout.ts"
import { HandleField, MAX_FILES } from "../core.ts"
import { Head } from "../../../kernel/tables/store.ts"
import { chooseForFile } from "../scene.ts"
import { holderOf } from "../lock-keeper.ts"
import { makeWorld } from "../world.ts"
import { auditKernel, auditLive, auditNow, auditSystem } from "../audit/kernel.ts"
import { auditFiles } from "../audit/files.ts"

await chooseForFile(afterAll)

test("the audit recounts threads, memory users, app members and queued processes from their rows", () => {
  const { kernel, tasks, words } = makeWorld()
  const { slot } = tasks[0]!
  const row = PROC_BASE + slot * P.WORDS
  expect(auditKernel(kernel)).toEqual([])
  words[row + P.Threads] = 1
  words[row + P.Waiters] = 1
  words[row + P.KeptMemory] = 1
  words[MEMORY_BASE + M.Size] = 1
  words[row + P.App] = 1
  words[G.Queued] = 1
  expect(auditKernel(kernel)).toEqual([
    `process ${slot}: 1 threads noted, 0 listed, 0 there`,
    `process ${slot}: 1 waiters noted, 0 there`,
    "memory 0: used 0, 1 processes have it",
    "memory 0: 0 pages count, and it has 1",
    "memory 0: 1 pages, and nobody has made it",
    "app 0: 0 processes noted, 1 there",
    "1 processes in the queue noted, 0 there",
  ])
})

test("a directory must have both a reference and a matching store handle", () => {
  const { kernel, files, words, store, at, tasks } = makeWorld()
  const file = words[PROC_BASE + tasks[0]!.slot * P.WORDS + P.Cwd]! - 1
  const row = FILE_BASE + file * F.WORDS
  const handle = words[row + F.Target]!
  const ino = store[at.handle + handle * HandleField.WORDS + HandleField.INODE]
  expect(handle).toBeGreaterThan(0)
  expect(auditFiles(kernel, files)).toEqual([])
  words[row + F.Refs]!++
  expect(auditKernel(kernel)).toEqual([`file ${file}: 2 refs noted, 1 held`])
  words[row + F.Target] = 0
  expect(auditFiles(kernel, files)).toEqual([
    `handle ${handle} of file ${ino} names row ${file}, which is Directory`,
  ])
  expect(auditFiles(kernel, files, [handle])).toEqual([])
})

test("the live checks see the same wrong block count and give the lock back", async () => {
  const { kernel, words } = makeWorld()
  const count = words[G.Blocks]!
  words[G.Blocks]!++
  const wrong = [`${count + 1} blocks noted, ${count} taken`]
  expect(auditNow(kernel)).toEqual(wrong)
  expect(holderOf(kernel)).toBe(0)
  expect(await auditLive(kernel)).toEqual(wrong)
  expect(holderOf(kernel)).toBe(0)
})

test("the audit names a handle past the end of the store", () => {
  const { kernel, files, at, store } = makeWorld()
  const handle = Math.ceil((store.length - at.handle) / HandleField.WORDS)
  store[Head.HANDLE_HIGH] = handle + 1
  const message = `handle ${handle} of file undefined names row NaN, which is Free`
  expect(auditFiles(kernel, files)).toContain(message)
})

const WORKER = 1
const INO = 2
/** A Worker has a file open for itself. Answers the handle, and what closes it. */
function openInWorker({ at, store }: ReturnType<typeof makeWorld>) {
  const handle = store[Head.HANDLE_HIGH]!++
  const row = at.handle + handle * HandleField.WORDS
  store[row + HandleField.OWNER] = MAX_FILES + WORKER + 1
  store[row + HandleField.INODE] = INO
  const close = (): void => void (store[row + HandleField.INODE] = 0)
  const message = `handle ${handle} of file ${INO} names row ${MAX_FILES + WORKER}, which is Free`
  return { close, message }
}

test("the audit of a system waits until a Worker has closed its own file", async () => {
  const world = makeWorld()
  const { close, message } = openInWorker(world)
  expect(auditNow(world.kernel, world.files)).toEqual([message])
  let isOver = false
  const audit = auditSystem(world, Infinity).finally(() => (isOver = true))
  await Bun.sleep(30)
  expect({ isOver, holder: holderOf(world.kernel) }).toEqual({ isOver: false, holder: 0 })
  close()
  expect(await audit).toEqual([])
  expect(holderOf(world.kernel)).toBe(0)
})

test("a file that a Worker never closes is wrong", async () => {
  const world = makeWorld()
  const { message } = openInWorker(world)
  expect(await auditSystem(world, 30)).toEqual([message])
  expect(holderOf(world.kernel)).toBe(0)
})

test("the audit does not wait for a Worker when the handle of a row is wrong", async () => {
  const world = makeWorld()
  const { kernel, files, words, tasks } = world
  const { message } = openInWorker(world)
  const file = words[PROC_BASE + tasks[0]!.slot * P.WORDS + P.Cwd]! - 1
  words[FILE_BASE + file * F.WORDS + F.Target] = 0
  const wrong = auditFiles(kernel, files)
  expect(wrong).toHaveLength(2)
  expect(wrong).toContain(message)
  expect(await auditSystem(world, Infinity)).toEqual(wrong)
})
