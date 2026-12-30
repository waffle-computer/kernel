/** A Worker may compile a file for later without a process. A real start always comes first. */
import { expect, test } from "bun:test"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { fillWaiting } from "../../../kernel/late/filled.ts"
import { PAGE } from "../../../kernel/worker/program.ts"
import { whenStepped } from "../../../kernel/worker/stepped.ts"
import { ownCore, type AnyRustCore, type OwnCore } from "../apps/own-core.ts"
import { LockKeeper } from "../lock-keeper.ts"
import { bootWith } from "../check.ts"
import { COLD_MAP, Head, InodeField, LoadField, LoadState } from "../../../kernel/tables/store.ts"
import { Errno, PAGE_OWNER } from "../../../kernel/tables/layout.ts"
import { NO_THREAD, Unfinished } from "../../../kernel/worker/task/unfinished.ts"
import type { RustCore } from "../core.ts"
import { Core, coreNamed } from "../core/builds.ts"
import { Image, standsFor } from "../core/image.ts"
import { ALL_STEPS_HANG_MS, besideHost, openFiles, sceneOf } from "../scene.ts"
import type { World } from "../world.ts"
import { build } from "./module.ts"
import { auditKernel } from "../audit/kernel.ts"

const chosen = coreNamed(process.env.LAB_CORE)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
const checked = test.skipIf(chosen !== Core.CHECKED)
const PATH = "/tool"
const program = (pages: number) => build({ functions: [{ code: [], export: "_start" }], pages })
const PROGRAM = program(1)

async function ready(bytes: Uint8Array = PROGRAM, options: Parameters<typeof bootWith>[3] = {}) {
  const shared: string[] = []
  const host = await bootWith([], () => "", undefined, {
    ...options,
    pages: 256,
    fileRows: 128,
    shareFile: ({ key }) => void shared.push(key),
  })
  const scene = await sceneOf(host)
  scene.root.put(PATH, bytes, 0o755)
  const before = openFiles(scene)
  return { host, scene, shared, before }
}

/** Change the file after the last byte was read, before the Worker is able to use it. */
function afterRead(change: () => void): OwnCore {
  return ownCore(
    (Base: AnyRustCore) =>
      class extends Base {
        override readProgram(...given: Parameters<RustCore["readProgram"]>) {
          const count = super.readProgram(...given)
          if (count && count > 0 && given[0] === NO_THREAD) change()
          return count
        }
      },
  )
}

inRust("the last byte and the version have to belong to the same file contents", async () => {
  let changed = false
  const replace = afterRead(() => {
    if (changed) return
    changed = true
    scene.root.put(PATH, program(2), 0o755)
  })
  const { host, scene, shared, before } = await ready(PROGRAM, replace)
  await host.compileAhead(PATH)
  expect(changed).toBe(true)
  expect(shared).toEqual([])
  expect(openFiles(scene)).toBe(before)
  await host.compileAhead(PATH)
  expect(shared).toHaveLength(1)
})

/** Hold the lock without beginning a store transaction or changing a process. */
function whileBusy<T>({ kernel }: World, work: () => T): T {
  const other = new LockKeeper(kernel, kernel.worker)
  other.take()
  try {
    return work()
  } finally {
    other.drop()
  }
}

inRust("a busy lock makes the Worker drop the hint even if it is free next turn", async () => {
  const { host, scene, shared, before } = await ready()
  const attempt = whileBusy(scene, () => host.compileAhead(PATH))
  await attempt
  expect(shared).toEqual([])
  expect(openFiles(scene)).toBe(before)
  await host.compileAhead(PATH)
  expect(shared).toHaveLength(1)
})

inRust("a hint drops a busy open or version check inside the reader", async () => {
  const { host, scene, before } = await ready()
  const core = host.core!
  const open = () => core.openProgram(NO_THREAD, PATH, new Unfinished(NO_THREAD))
  host.kernel.awaitLock = refuseParking
  expect(whileBusy(scene, open)).toBe(-Errno.AGAIN)
  expect(openFiles(scene)).toBe(before)
  const file = open()
  if (typeof file !== "object") throw new Error(`open failed: ${file}`)
  try {
    const check = () => core.openedProgram(NO_THREAD, file.handle)
    expect(whileBusy(scene, check)).toBe(-Errno.AGAIN)
    expect(check()).toEqual(file)
  } finally {
    await core.forgetAhead(file.handle, host.files.lock)
  }
  expect(openFiles(scene)).toBe(before)
})

inRust("a hint never asks the page for contents replaced after the open", async () => {
  const { host, scene, before } = await ready()
  const core = host.core!
  const { root, files, kernel } = scene
  const image = new Image([PROGRAM, program(2)])
  root.unlink(PATH)
  image.install(scene, PATH, 0)
  const by = new Unfinished(NO_THREAD)
  const open = () => core.openProgram(NO_THREAD, PATH, by)
  expect(open()).toBe(-Errno.ACCES)
  expect(await fillWaiting(kernel, files, scene.rowOf(PATH), standsFor(0), PROGRAM)).toBe(0)
  const file = open()
  if (typeof file !== "object") throw new Error(`open failed: ${file}`)
  try {
    image.install(scene, PATH, 1)
    const into = new Uint8Array(PROGRAM.length)
    expect(core.readProgram(NO_THREAD, file.handle, into, 0, by)).toBe(-Errno.NOENT)
    expect(by.hasAskedPage).toBe(false)
  } finally {
    await core.forgetAhead(file.handle, host.files.lock)
  }
  expect(openFiles(scene)).toBe(before)
})

function refuseParking(): never {
  throw new Error("a hint tried to park its Worker")
}

inRust("a hint gives the Worker another turn to close its file after a busy check", async () => {
  let released = false
  const rival = afterRead(() => {
    const mutex = new LockKeeper(scene.kernel, scene.kernel.worker)
    if (!mutex.tryTake()) throw new Error("the lock was already taken")
    setTimeout(() => {
      mutex.drop()
      released = true
    })
  })
  const { host, scene, before, shared } = await ready(PROGRAM, rival)
  host.kernel.awaitLock = refuseParking
  await host.compileAhead(PATH)
  expect(released).toBe(true)
  expect(shared).toEqual([])
  expect(openFiles(scene)).toBe(before)
  expect(auditKernel(host.kernel)).toEqual([])
})

inRust(
  "a hint yields when the lock is taken between closing and freeing an unlinked file",
  async () => {
    const rival = afterRead(() => scene.root.unlink(PATH))
    const { host, scene, before } = await ready(PROGRAM, rival)
    const mutex = new LockKeeper(scene.kernel, scene.kernel.worker)
    const core = host.core!
    const whole = core.whole.bind(core)
    let taken = false
    core.whole = <T>(work: () => T): T => {
      const result = whole(work)
      if (!taken && scene.store[Head.DYING] !== 0) {
        mutex.take()
        taken = true
        queueMicrotask(() => mutex.drop())
      }
      return result
    }
    host.kernel.awaitLock = refuseParking
    await host.compileAhead(PATH)
    expect(taken).toBe(true)
    expect(scene.store[Head.DYING]).toBe(0)
    expect(openFiles(scene)).toBe(before)
    expect(auditKernel(host.kernel)).toEqual([])
  },
)

inRust("a new hint asks again after a previous Worker left a disk error unread", async () => {
  const { host, scene } = await ready()
  await checkHint(scene)
  // A request without a thread uses the Worker's own row, even when the page makes it.
  await checkHint(await besideHost(host, PAGE_OWNER))
})

async function checkHint({ at, kernel, store }: World): Promise<void> {
  const { core } = kernel
  if (!core) throw new Error("missing Rust core")
  const file = core.openProgram(NO_THREAD, PATH, new Unfinished(NO_THREAD))
  if (typeof file !== "object") throw new Error(`open failed: ${file}`)
  const page = at.inode + file.row * InodeField.WORDS + InodeField.DIRECT
  const saved = store[page]!
  const row = Head.LOADS + kernel.mutex.owner * LoadField.WORDS
  const state = row + LoadField.STATE
  const into = new Uint8Array(PROGRAM.length)
  const read = (by: Unfinished) => core.readProgram(NO_THREAD, file.handle, into, 0, by)
  try {
    store[page] = COLD_MAP
    expect(read(new Unfinished(NO_THREAD))).toBe(BLOCK)
    expect(store[state]).toBe(LoadState.ASKED)
    store[row + LoadField.ERRNO] = -Errno.IO
    store[state] = LoadState.DONE

    expect(read(new Unfinished(NO_THREAD))).toBe(BLOCK)
    expect(store[state]).toBe(LoadState.ASKED)

    // This time the replacement arrives before the answer. It must wait out the
    // old request, ignore its error and then ask for the same page itself.
    const next = new Unfinished(NO_THREAD)
    expect(read(next)).toBe(BLOCK)
    store[row + LoadField.ERRNO] = -Errno.IO
    store[state] = LoadState.DONE
    expect(read(next)).toBe(BLOCK)
    expect(store[state]).toBe(LoadState.ASKED)
    store[page] = saved
    store[row + LoadField.ERRNO] = 0
    store[state] = LoadState.DONE
    expect(read(next)).toBe(PROGRAM.length)
    expect(into).toEqual(PROGRAM)
    expect(store[state]).toBe(LoadState.NONE)
  } finally {
    store[page] = saved
    await core.forgetAhead(file.handle, kernel.mutex)
  }
}

inRust("a full handle table costs no hold and the same file can be compiled later", async () => {
  const { host, scene, shared, before } = await ready()
  const { core } = scene.kernel
  if (!core) throw new Error("missing Rust core")
  const slot = scene.tasks[0]!.slot
  const handles: number[] = []
  const by = new Unfinished(slot)
  const held = host.kernel.memoryHeld()
  for (;;) {
    const opened = core.openProgram(slot, PATH, by)
    if (typeof opened !== "object") {
      expect(opened).toBe(-Errno.NFILE)
      break
    }
    expect(opened.handle).toBeGreaterThanOrEqual(0)
    handles.push(opened.handle)
  }
  try {
    await host.compileAhead(PATH)
    expect(shared).toEqual([])
    expect(host.kernel.memoryHeld()).toBe(held)
    // A real start must still be able to open the file while a hint would be reading it.
    expect(handles.length).toBeGreaterThan(0)
    expect(core.forgetProgram(slot, handles.pop()!)).toBe(0)
    await host.compileAhead(PATH)
    expect(shared).toEqual([])
    const last = core.openProgram(slot, PATH, by)
    if (typeof last !== "object") throw new Error(`last handle unavailable: ${last}`)
    handles.push(last.handle)
  } finally {
    for (const handle of handles) expect(core.forgetProgram(slot, handle)).toBe(0)
  }
  expect(openFiles(scene)).toBe(before)
  await host.compileAhead(PATH)
  expect(shared).toHaveLength(1)
})

/** Copy the tables at the cut, then let the operation finish. Recover only what the lost Worker had published by that step. */
checked(
  "a Worker lost at any step of reading ahead leaves no handle or memory",
  async () => {
    // A transient refusal leaves no compiled module or permanent failure for the next iteration.
    const bytes = build({
      functions: [{ code: [], export: "_start" }],
      pages: 1,
      customs: [["padding", new Uint8Array(PAGE)]],
    })
    const { host, scene, before } = await ready(bytes, {
      compile: () => Promise.reject(new RangeError("out of memory")),
      diagnostic: () => {},
    })
    const { words, worker } = host.kernel
    const start = words.slice()
    const lost = new Int32Array(words.length)
    let hadBoth = false
    for (let step = 0; ; step++) {
      words.set(start)
      let left = step
      whenStepped(() => {
        if (left-- === 0) lost.set(words)
      })
      try {
        await host.compileAhead(PATH)
      } finally {
        whenStepped(undefined)
      }
      if (left >= 0) break
      words.set(lost)
      hadBoth ||= openFiles(scene) > before && scene.kernel.memoryHeld() > 0
      await scene.kernel.recover(worker)
      expect([step, openFiles(scene), scene.kernel.memoryHeld()]).toEqual([step, before, 0])
    }
    expect(hadBoth).toBe(true)
  },
  ALL_STEPS_HANG_MS,
)
