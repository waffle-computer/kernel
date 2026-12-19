import { expect, test } from "bun:test"
import { EBADF } from "../core/control/errno.js"
import { FDFLAG_APPEND } from "../core/fd-flags.js"
import { RIGHTS_ALL } from "../core/rights.js"
import {
  type CommittedResource,
  joinSpawnResources,
  type WireResource,
} from "../proc/owner/attachment.js"
import type { OwnerWireBinding } from "../proc/owner/request-codec.js"
import type { OwnerSpawnStep } from "../proc/owner/spawn.js"
import { StageActionKind } from "../vfs/kernel/stage-action-kind.js"
import type { StageFileAction } from "../vfs/kernel/stage-context.js"
import { createExactOwnerHarness, exactRootSpawnRequest } from "./fixtures/exact-owner.js"

// `posix_spawn` in a process with several threads. The spawner lists its descriptors, and another
// thread closes or replaces one before the owner stages the child. Each test makes that change at a
// fixed point: after the list, while the request waits.

const PARENT = 100
/** The harness hands out context keys from here. */
const FIRST_CHILD = 200
const CHILD_KEYS = 16
/** A number no test gives a descriptor of its own. */
const TARGET = 30

type Harness = Awaited<ReturnType<typeof createExactOwnerHarness>>

/** A spawner with a root directory and two files, described as its thread lists them. */
async function withSpawner(run: (spawner: Spawner) => Promise<void>) {
  const arm: { step?: OwnerSpawnStep; change?: () => Promise<unknown> } = {}
  const harness = await createExactOwnerHarness({
    barrier: async (step) => {
      if (step === arm.step) await arm.change?.()
    },
  })
  try {
    const { parentVfs } = harness
    const root = await parentVfs.open("/", { access: "read", directory: true })
    const kept = await parentVfs.open("/kept", { access: "readwrite", create: true })
    const raced = await parentVfs.open("/raced", { access: "readwrite", create: true })
    await run({ harness, root, kept, raced, arm })
  } finally {
    await harness.dispose()
  }
}

interface Spawner {
  readonly harness: Harness
  readonly root: number
  readonly kept: number
  readonly raced: number
  readonly arm: { step?: OwnerSpawnStep; change?: () => Promise<unknown> }
}

function slots(harness: Harness, contextKey: number) {
  return harness.processTable.getProcess(contextKey)!.fds
}

/** Spawn from the list the thread took, after `change`, or with `change` armed at a later step. */
async function spawn(
  { harness, root, kept, raced }: Spawner,
  change: () => Promise<unknown>,
  stageActions?: readonly StageFileAction[],
  /** Descriptors whose slot the list does not name. */
  unnamed: readonly number[] = [],
): Promise<number> {
  const table = slots(harness, PARENT)
  const listed = [root, kept, raced]
  const bindings = listed.map((fd, reference): OwnerWireBinding => {
    const incarnation = table.require(fd).slotIncarnation
    return {
      fd,
      reference,
      rightsBase: RIGHTS_ALL,
      rightsInheriting: RIGHTS_ALL,
      ...(unnamed.includes(fd) ? {} : { sourceSlot: { fd, incarnation } }),
      ...(fd === root ? { preopen: "/" } : {}),
    }
  })
  const resources = listed.map((kernelFd): WireResource => ({
    kind: "vfs",
    resource: kernelFd === root ? "directory" : "file",
    kernelFd,
  }))
  await change()
  const launched = harness.payloads.length
  const result = await harness.submitSpawn(
    exactRootSpawnRequest(root, {
      snapshotDescriptors: true,
      bindings,
      resources,
      ...(stageActions ? { stageActions } : {}),
    }),
  )
  // The page joins the launch with one attachment entry for each resource of the request.
  for (const { transport } of harness.payloads.slice(launched)) {
    const bindings = transport.bindings.map((binding) => ({ ...binding }))
    const attachment = { entries: resources.map(() => ({ kind: "vfs" as const })) }
    const committed = transport.resources as readonly CommittedResource[]
    const tokens = joinSpawnResources(committed, attachment, refuseBind, bindings)
    expect(bindings.every((binding) => tokens[binding.reference] !== undefined)).toBe(true)
  }
  return result
}

function refuseBind(): never {
  throw new Error("no pipe end is inherited here")
}

function liveChildren(harness: Harness): number[] {
  return Array.from({ length: CHILD_KEYS }, (_, index) => FIRST_CHILD + index).filter(
    (key) => harness.processTable.getProcess(key) !== undefined,
  )
}

/** The child's descriptor numbers as its program gets them, checked against its kernel table. */
function childFds(harness: Harness): number[] {
  const { contextKey, transport } = harness.payloads.at(-1)!
  const backing = transport.bindings.map((binding) => {
    const resource = transport.resources[binding.reference] as { readonly kernelFd: number }
    return resource.kernelFd
  })
  // A file action can put a descriptor at another kernel number than the program's.
  const kernel = slots(harness, contextKey).listEntries()
  expect(kernel.map((entry) => entry.fd).toSorted((a, b) => a - b)).toEqual(
    backing.toSorted((a, b) => a - b),
  )
  const fds = transport.bindings.map((binding) => binding.fd)
  return fds
}

test("a spawn leaves out a descriptor that another thread closed after the list", () =>
  withSpawner(async (spawner) => {
    const { harness, root, kept, raced } = spawner
    expect(await spawn(spawner, () => harness.parentVfs.closeFd(raced))).toBeGreaterThan(0)
    expect(childFds(harness)).toEqual([root, kept])
    expect(liveChildren(harness)).toEqual([harness.payloads.at(-1)!.contextKey])
  }))

// The spawner asks for the slot of each number as it lists them. It can miss one that closes and
// opens again meanwhile, and then names the file without its slot.
test("it leaves out one it listed without its slot, too", () =>
  withSpawner(async (spawner) => {
    const { harness, root, kept, raced } = spawner
    const close = () => harness.parentVfs.closeFd(raced)
    expect(await spawn(spawner, close, undefined, [raced])).toBeGreaterThan(0)
    expect(childFds(harness)).toEqual([root, kept])
  }))

test("a descriptor that was replaced reaches the child as the new file with the new flags", () =>
  withSpawner(async (spawner) => {
    const { harness, root, kept, raced } = spawner
    const { parentVfs } = harness
    const replacement = await parentVfs.open("/log", {
      access: "readwrite",
      create: true,
      append: true,
      cloexec: true,
    })
    const replace = async () => {
      await parentVfs.dup2(replacement, raced)
      await parentVfs.closeFd(replacement)
    }
    expect(await spawn(spawner, replace)).toBeGreaterThan(0)
    expect(childFds(harness)).toEqual([root, kept, raced])
    const payload = harness.payloads.at(-1)!
    const own = slots(harness, PARENT).require(raced)
    expect(slots(harness, payload.contextKey).require(raced).ofd).toBe(own.ofd)
    const { reference } = payload.transport.bindings.find((binding) => binding.fd === raced)!
    expect(payload.transport.resources[reference]).toMatchObject({ fdflags: FDFLAG_APPEND })
  }))

test("a descriptor that was replaced by a close-on-exec one does not reach the child", () =>
  withSpawner(async (spawner) => {
    const { harness, root, kept, raced } = spawner
    const { parentVfs } = harness
    const secret = await parentVfs.open("/secret", { access: "readwrite", create: true })
    const replace = () => parentVfs.dup2(secret, raced, { cloexec: true, isDup3: true })
    expect(await spawn(spawner, replace)).toBeGreaterThan(0)
    // `/secret` itself was opened after the list, without close-on-exec.
    expect(childFds(harness)).toEqual([root, kept, secret].toSorted((a, b) => a - b))
  }))

test("a file action that names a closed descriptor fails with EBADF", () =>
  withSpawner(async (spawner) => {
    const { harness, raced, kept } = spawner
    const action = { kind: StageActionKind.DUP2, oldFd: raced, newFd: TARGET } as const
    const close = () => harness.parentVfs.closeFd(raced)
    expect(await spawn(spawner, close, [action])).toBe(-EBADF)
    expect(harness.payloads).toEqual([])
    expect(liveChildren(harness)).toEqual([])
    // The spawner's own descriptors stay as they were.
    expect(slots(harness, PARENT).get(kept)).toBeDefined()
  }))

test("a change after the copy changes nothing for the child", () =>
  withSpawner(async (spawner) => {
    const { harness, root, kept, raced, arm } = spawner
    arm.step = "copied"
    arm.change = async () => {
      await harness.parentVfs.closeFd(raced)
      await harness.parentVfs.dup2(kept, root)
    }
    const action = { kind: StageActionKind.DUP2, oldFd: raced, newFd: TARGET } as const
    expect(await spawn(spawner, async () => {}, [action])).toBeGreaterThan(0)
    expect(childFds(harness)).toEqual([root, kept, raced, TARGET])
    const child = slots(harness, harness.payloads.at(-1)!.contextKey)
    expect(child.require(root).ofd.resource).toMatchObject({ file: { directory: true } })
  }))
