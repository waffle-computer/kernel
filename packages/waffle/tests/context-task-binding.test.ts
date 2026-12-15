import { MAX_OPEN_FDS_PER_PROCESS } from "../vfs/kernel/ofd.js"
import { afterEach, expect, test } from "bun:test"
import { Errno } from "../vfs/errno.js"
import { slotTableByteLength } from "../vfs/kernel/index.js"
import { requestedImage } from "../vfs/kernel/image-record.js"
import { NO_TASK, type TaskBinding } from "../vfs/kernel/task-binding.js"
import { VfsLockManager } from "../vfs/locks.js"
import { callersEqual } from "../vfs/transport/dispatcher-state.js"
import { VfsGuestClient } from "../vfs/transport/index.js"
import { ROOT_CALLER, type CallerContext } from "../vfs/types.js"
import { createKernelEnv, makeLaneSab, type KernelEnv } from "./helpers/authority-kernel-env.js"

// The filesystem kernel names a process by its context key. The owner task id rides on the
// context for process identity and lock ownership only: every route that makes a context binds
// the task it runs for, an exec successor keeps its predecessor's, and an embedder identity
// runs for none. Context numbers and task ids differ throughout so a mix-up cannot pass.

const envs: KernelEnv[] = []
afterEach(async () => {
  for (const env of envs.splice(0)) await env.dispose()
})

const caller = (contextKey: number): CallerContext => ({
  contextKey,
  uid: 0,
  gid: 0,
  umask: 0o022,
})
const decoder = new TextDecoder()
const RANGE = { style: "posix", type: "exclusive", length: 8n } as const

async function kernelEnv(options?: Parameters<typeof createKernelEnv>[0]): Promise<KernelEnv> {
  const env = await createKernelEnv(options)
  envs.push(env)
  return env
}

/** A guest lane on `contextKey`, created first as a process running for `task`. */
function guest(env: KernelEnv, contextKey: number, task: TaskBinding | undefined) {
  env.processTable.createProcess({
    contextKey,
    caller: caller(contextKey),
    ...(task ? { task } : {}),
  })
  return env.attachGuest(caller(contextKey))
}

/** The task binding of `contextKey`'s record. */
function taskOf(env: KernelEnv, contextKey: number): TaskBinding {
  const proc = env.processTable.requireProcess(contextKey)
  return { taskPid: proc.taskPid }
}

/** `l_pid` of the lock covering `[start, start + 8)` of `fd`, as F_GETLK reports it. */
async function lockPid(client: VfsGuestClient, fd: number, start: bigint) {
  return (await client.fcntlGetLock(fd, { ...RANGE, start }))?.pid
}

/**
 * Attach `contextKey` to a new lane and publish it, as a spawned image does: `adopt` takes its
 * pending record, `create` makes the record at attach.
 */
async function attachSpawned(
  env: KernelEnv,
  laneId: number,
  contextKey: number,
  source: number,
  mode: "adopt" | "create",
) {
  const sab = makeLaneSab(env.supervisor.ownerEpoch)
  const slotTable = new SharedArrayBuffer(slotTableByteLength(MAX_OPEN_FDS_PER_PROCESS))
  const channel = new MessageChannel()
  await env.spawns.handle(
    {
      id: 0,
      type: "attachSpawnedLane",
      laneId,
      contextKey,
      sab,
      doorbellPort: channel.port1,
      mode,
      sourceContextKey: source,
      parentCaller: caller(source),
      slotTable,
    },
    0,
  )
  if (env.processTable.requireProcess(contextKey).exec)
    await env.spawns.handle({ id: 0, type: "populateExec", laneId, contextKey }, 0)
  await env.spawns.handle({ id: 0, type: "publishProcess", contextKey }, 0)
  return new VfsGuestClient({
    laneId,
    sab,
    doorbellPort: channel.port2,
    ownerEpoch: env.supervisor.ownerEpoch,
    caller: caller(contextKey),
    slotTable,
  })
}

test("every route that makes a context binds the owner task it runs for", async () => {
  const env = await kernelEnv()
  const parentTask = { taskPid: 7 }
  const parent = guest(env, 40, parentTask)
  const fd = await parent.client.open("/locks", { access: "readwrite", create: true })
  const auth = await env.attachAuthority()

  // Owner spawn without file actions, and with them: STAGE_CONTEXT carries the child's task.
  await auth.kernel.stageContext({
    parentContextKey: 40,
    childContextKey: 41,
    task: { taskPid: 9 },
  })
  await auth.kernel.stageContext({
    parentContextKey: 40,
    childContextKey: 42,
    task: { taskPid: 10 },
    actions: [{ kind: "close", fd }],
  })
  // The clone-only route: SPAWN_FDS over the authority lane packs the task beside the fds.
  await auth.kernel.spawnFds(40, 43, [fd], { taskPid: 11 })
  expect(taskOf(env, 41)).toEqual({ taskPid: 9 })
  expect(taskOf(env, 42)).toEqual({ taskPid: 10 })
  expect(taskOf(env, 43)).toEqual({ taskPid: 11 })

  // Fork: the child context runs for the new task, and a successor the
  // fork child stages for its exec keeps that task.
  const childKey = await auth.kernel.forkEnterChild(parent.laneId, 44, 12)
  expect(taskOf(env, 44)).toEqual({ taskPid: 12 })
  await auth.kernel.stageContext({
    parentContextKey: childKey,
    childContextKey: 45,
    sameTask: true,
  })
  expect(taskOf(env, 45)).toEqual({ taskPid: 12 })
  expect(taskOf(env, 40)).toEqual(parentTask)

  // An embedder identity is a real context with no task.
  guest(env, 46, undefined)
  expect(taskOf(env, 46)).toEqual({ taskPid: NO_TASK })
})

test("every route that makes a context gives its caller that context's key", async () => {
  const env = await kernelEnv()
  const parent = guest(env, 80, { taskPid: 41 })
  const fd = await parent.client.open("/caller", { access: "readwrite", create: true })
  const auth = await env.attachAuthority()
  await auth.kernel.stageContext({
    parentContextKey: 80,
    childContextKey: 81,
    task: { taskPid: 42 },
  })
  await auth.kernel.spawnFds(80, 82, [fd], { taskPid: 43 })
  const childKey = await auth.kernel.forkEnterChild(parent.laneId, 83, 44)
  await auth.kernel.stageContext({
    parentContextKey: childKey,
    childContextKey: 84,
    sameTask: true,
  })
  const created = await attachSpawned(env, 901, 85, 80, "create")
  try {
    // Each child is made from its parent's caller, yet names its own context, so a sibling lane
    // that attaches with the context's caller compares equal to it.
    for (const contextKey of [80, 81, 82, 83, 84, 85]) {
      const recorded = env.processTable.requireProcess(contextKey).caller
      expect(recorded.contextKey).toBe(contextKey)
      expect(callersEqual(recorded, caller(contextKey))).toBe(true)
    }
  } finally {
    created.close()
  }
})

test("caller equality compares the context key with the credentials, never the umask", () => {
  expect(callersEqual(caller(90), caller(90))).toBe(true)
  expect(callersEqual(caller(90), { ...caller(90), umask: 0o077 })).toBe(true)
  expect(callersEqual(caller(90), caller(91))).toBe(false)
  expect(callersEqual(caller(90), { ...caller(90), uid: 1000 })).toBe(false)
})

test("F_GETLK names the owning task for parent, fork child and embedder locks", async () => {
  const env = await kernelEnv()
  const parent = guest(env, 50, { taskPid: 21 })
  const embedder = guest(env, 51, undefined)
  const observer = guest(env, 52, { taskPid: 22 })
  const parentFd = await parent.client.open("/locks", { access: "readwrite", create: true })
  const embedderFd = await embedder.client.open("/locks", { access: "readwrite" })
  const observerFd = await observer.client.open("/locks", { access: "readwrite" })
  await parent.client.fcntlLock(parentFd, { ...RANGE, start: 0n })
  await embedder.client.fcntlLock(embedderFd, { ...RANGE, start: 16n })

  const auth = await env.attachAuthority()
  await auth.kernel.forkEnterChild(parent.laneId, 53, 23)
  // The fork child shares the parent's lane; its own lock belongs to its own task.
  await parent.client.fcntlLock(parentFd, { ...RANGE, start: 32n })

  expect(await lockPid(observer.client, observerFd, 0n)).toBe(21)
  expect(await lockPid(observer.client, observerFd, 32n)).toBe(23)
  // An owner with no task reports 0, as a lock held by no process does.
  expect(await lockPid(observer.client, observerFd, 16n)).toBe(0)
})

test("a flock waiter belongs to its context's task, so another task's exit never cancels it", async () => {
  const parked = Promise.withResolvers<void>()
  const env = await kernelEnv({ locks: new VfsLockManager({ onWaiterParked: parked.resolve }) })
  const holder = guest(env, 70, { taskPid: 41 })
  const waiter = guest(env, 71, { taskPid: 42 })
  // This task's pid is the waiter's context number.
  guest(env, 72, { taskPid: 71 })
  const holderFd = await holder.client.open("/flock", { access: "readwrite", create: true })
  const waiterFd = await waiter.client.open("/flock", { access: "readwrite" })
  await holder.client.flock(holderFd, "exclusive")
  const waiting = waiter.client.flock(waiterFd, "exclusive")
  await parked.promise

  await env.processTable.exitProcess(72)
  await holder.client.flock(holderFd, "unlock")
  await expect(waiting).resolves.toBeUndefined()
})

test("a public handle and a task with the same number are separate POSIX lock owners", async () => {
  const env = await kernelEnv()
  // A public handle runs in context 1 for no task; this guest runs for task 1.
  const task = guest(env, 90, { taskPid: ROOT_CALLER.contextKey })
  const root = await env.engine.openRoot("/", {}, ROOT_CALLER)
  const handle = await root.open("ranges", { access: "readwrite", create: true })
  try {
    await handle.lock({ ...RANGE, start: 0n })
    const fd = await task.client.open("/ranges", { access: "readwrite" })
    await expect(task.client.fcntlLock(fd, { ...RANGE, start: 0n })).rejects.toMatchObject({
      errno: Errno.EAGAIN,
    })
    // The handle's lock names no process, and the task's unlock leaves it in place.
    expect(await lockPid(task.client, fd, 0n)).toBe(0)
    await task.client.fcntlLock(fd, { ...RANGE, start: 0n, type: "unlock" })
    expect(await lockPid(task.client, fd, 0n)).toBe(0)
  } finally {
    await handle.close()
    await root.close()
  }
})

const EXEC_ROUTES = ["page port", "exact table", "authority lane", "empty exec"] as const
// An embedder identity's locks belong to its context, and its exec successor keeps them too.
const PREDECESSORS = [
  { label: "a task's", task: { taskPid: 31 }, lockPid: 31 },
  { label: "an embedder's", task: undefined, lockPid: 0 },
] as const

/** Stage `62` as `60`'s exec successor over `route`; no request names a task. */
async function reserveSuccessor(env: KernelEnv, route: (typeof EXEC_ROUTES)[number], fd: number) {
  if (route === "page port" || route === "exact table") {
    await env.spawns.handle(
      {
        id: 0,
        type: "reserveExec",
        sourceContextKey: 60,
        childContextKey: 62,
        fds: [fd],
        ...(route === "exact table" ? { streams: [] } : {}),
      },
      0,
    )
    return attachSpawned(env, 900, 62, 60, "adopt")
  }
  if (route === "authority lane") {
    const auth = await env.attachAuthority()
    await auth.kernel.stageContext({ parentContextKey: 60, childContextKey: 62, sameTask: true })
    return attachSpawned(env, 900, 62, 60, "adopt")
  }
  await env.processTable.reserveExec(60, 62, { fds: [] }, 0)
  return attachSpawned(env, 900, 62, 60, "adopt")
}

for (const route of EXEC_ROUTES)
  for (const predecessorKind of PREDECESSORS)
    test(`${predecessorKind.label} exec successor over the ${route} keeps the locks when the predecessor retires late`, async () => {
      const env = await kernelEnv()
      const predecessor = guest(env, 60, predecessorKind.task)
      const observer = guest(env, 61, { taskPid: 32 })
      const fd = await predecessor.client.open("/locks", { access: "readwrite", create: true })
      const observerFd = await observer.client.open("/locks", { access: "readwrite" })
      await predecessor.client.fcntlLock(fd, { ...RANGE, start: 0n })
      expect(await lockPid(observer.client, observerFd, 0n)).toBe(predecessorKind.lockPid)

      const successor = await reserveSuccessor(env, route, fd)
      try {
        expect(taskOf(env, 62)).toEqual(taskOf(env, 60))
        // The predecessor's context retires only after the successor runs.
        await env.processTable.exitProcess(60)
        expect(await lockPid(observer.client, observerFd, 0n)).toBe(predecessorKind.lockPid)
        // A lock the successor takes after exec has the same owner.
        const successorFd = await successor.open("/locks", { access: "readwrite" })
        await successor.fcntlLock(successorFd, { ...RANGE, start: 16n })
        expect(await lockPid(observer.client, observerFd, 16n)).toBe(predecessorKind.lockPid)
        // The owner's last context exiting releases both.
        await env.processTable.exitProcess(62)
        expect(await lockPid(observer.client, observerFd, 0n)).toBeUndefined()
        expect(await lockPid(observer.client, observerFd, 16n)).toBeUndefined()
      } finally {
        successor.close()
      }
    })

test("a fork exec resolves in the parent context's active fork child, never by task pid", async () => {
  const env = await kernelEnv()
  const parent = guest(env, 70, { taskPid: 41 })
  await parent.client.mkdir("/parent-dir", 0o755)
  await parent.client.mkdir("/child-dir", 0o755)
  await parent.client.mkdir("/other-dir", 0o755)
  await parent.client.chdir("/parent-dir")
  // An unrelated context that runs for the fork child's task, in another directory.
  const unrelated = guest(env, 72, { taskPid: 42 })
  await unrelated.client.chdir("/other-dir")

  const auth = await env.attachAuthority()
  const childKey = await auth.kernel.forkEnterChild(parent.laneId, 71, 42)
  await parent.client.chdir("/child-dir")
  const forkCwd = () =>
    env.processTable.withCwdRefForContext({ forkParentContextKey: 70 }, async (cwd) =>
      decoder.decode(await env.engine.reconstructRetainedDirPath(cwd!)),
    )
  expect(await forkCwd()).toBe("/child-dir")

  // Once the fork child leaves, the parent has none, whatever else runs for its task.
  await env.spawns.handle(
    { type: "forkExitChild", parentLaneId: parent.laneId, childContextKey: childKey, mode: "exit" },
    auth.laneId,
  )
  await expect(forkCwd()).rejects.toMatchObject({ errno: Errno.ESRCH })
  expect(taskOf(env, 72).taskPid).toBe(42)
})

test("fork exit restores the original binding, shared slots and cancellation subscription", async () => {
  const env = await kernelEnv()
  const lane = guest(env, 100, { taskPid: 29 })
  const { kernel } = await env.attachAuthority()
  const table = env.processTable
  const parent = table.requireProcess(100)
  const slots = parent.fds.slotTable
  expect(slots).toBeDefined()
  const original = env.dispatcher.prepareForkEnter(lane.laneId)
  expect(original).toEqual({ parentContextKey: 100, parentIncarnation: parent.incarnation })
  const key = await kernel.forkEnterChild(lane.laneId, 101, 30)
  expect(key).toBe(101)
  const child = table.requireProcess(key)
  expect(child.fds.slotTable).toBe(slots)
  expect(child.threadCancels.get(lane.laneId)?.size).toBe(1)
  expect(parent.threadCancels.has(lane.laneId)).toBe(false)
  await kernel.forkExitChild(lane.laneId, key, "exit")
  expect(parent.fds.slotTable).toBe(slots)
  expect(parent.threadCancels.get(lane.laneId)?.size).toBe(1)
  expect(env.dispatcher.prepareForkEnter(lane.laneId)).toEqual(original)
  const next = await kernel.forkEnterChild(lane.laneId, 102, 31)
  await kernel.forkExitChild(lane.laneId, key, "exit")
  expect(table.requireProcess(next).fds.slotTable).toBe(slots)
  await kernel.forkExitChild(lane.laneId, next, "exit")
  expect(decoder.decode(await lane.client.getcwd())).toBe("/")
})

test("an absent stage join leaves allocation open while a fence refuses a late attach", async () => {
  const env = await kernelEnv()
  const { kernel } = await env.attachAuthority()
  await kernel.retireStagedContext(101)
  env.processTable.createProcess({ contextKey: 101 })
  await kernel.fenceContext(102)
  await kernel.retireStagedContext(102)
  const attach = () => env.processTable.claimSpawned(102, "create", 101, caller(101))
  expect(attach).toThrow(expect.objectContaining({ errno: Errno.EEXIST }))
})

test("equal numeric keys in separate filesystems have independent lifetimes", async () => {
  const first = await kernelEnv()
  const second = await kernelEnv()
  const a = guest(first, 1, { taskPid: 29 })
  const b = guest(second, 1, { taskPid: 30 })
  await a.client.mkdir("/private", 0o755)
  await first.processTable.exitProcess(1)
  expect(taskOf(second, 1)).toEqual({ taskPid: 30 })
  await expect(b.client.chdir("/private")).rejects.toMatchObject({ errno: Errno.ENOENT })
})

test("initProcessCwd binds taskPid on commit for new and existing contexts and rolls back cleanly", async () => {
  const env = await kernelEnv()

  // 1. New context rolled back before commit leaves no record and never bumps lastTaskPid.
  expect(env.processTable.lastTaskPid()).toBe(NO_TASK)
  const rolledTx = (await env.spawns.handle(
    {
      id: 1,
      type: "initProcessCwd",
      contextKey: 121,
      caller: caller(121),
      cwd: "/",
      task: { taskPid: 1 },
    },
    0,
  )) as number
  expect(env.processTable.requireProcess(121).taskPid).toBe(NO_TASK)
  expect(env.processTable.lastTaskPid()).toBe(NO_TASK)
  await env.spawns.handle({ id: 2, type: "rollbackProcessCwd", txId: rolledTx }, 0)
  expect(env.processTable.getProcess(121)).toBeUndefined()
  expect(env.processTable.lastTaskPid()).toBe(NO_TASK)

  // 2. New context committed binds taskPid=1 and lockOwnerPid=1; locks survive exec and release on exit.
  const committedTx = (await env.spawns.handle(
    {
      id: 3,
      type: "initProcessCwd",
      contextKey: 121,
      caller: caller(121),
      cwd: "/",
      task: { taskPid: 1 },
    },
    0,
  )) as number
  expect(env.processTable.lastTaskPid()).toBe(NO_TASK)
  await env.spawns.handle({ id: 4, type: "commitProcessCwd", txId: committedTx }, 0)
  expect(env.processTable.lastTaskPid()).toBe(1)
  expect(taskOf(env, 121)).toEqual({ taskPid: 1 })
  expect(env.processTable.requireProcess(121).fds.lockOwnerPid).toBe(1)

  const observer = guest(env, 120, { taskPid: 99 })
  const observerFd = await observer.client.open("/root-locks", {
    access: "readwrite",
    create: true,
  })

  const bootedLane = env.attachGuest(caller(121))
  const bootedFd = await bootedLane.client.open("/root-locks", { access: "readwrite" })
  await bootedLane.client.fcntlLock(bootedFd, { ...RANGE, start: 0n })
  expect(await lockPid(observer.client, observerFd, 0n)).toBe(1)

  await env.processTable.reserveExec(121, 122, { fds: [bootedFd] }, 0)
  const successor = await attachSpawned(env, 950, 122, 121, "adopt")
  try {
    expect(taskOf(env, 122)).toEqual({ taskPid: 1 })
    await env.processTable.exitProcess(121)
    expect(await lockPid(observer.client, observerFd, 0n)).toBe(1)
    await env.processTable.exitProcess(122)
    expect(await lockPid(observer.client, observerFd, 0n)).toBeUndefined()
  } finally {
    successor.close()
  }

  // 3. Existing unbound context: rollback leaves NO_TASK; commit rebinds taskPid and lockOwnerPid.
  const existing = guest(env, 123, undefined)
  const existingRollTx = (await env.spawns.handle(
    {
      id: 5,
      type: "initProcessCwd",
      contextKey: 123,
      caller: caller(123),
      cwd: "/",
      task: { taskPid: 1 },
    },
    0,
  )) as number
  await env.spawns.handle({ id: 6, type: "rollbackProcessCwd", txId: existingRollTx }, 0)
  expect(taskOf(env, 123)).toEqual({ taskPid: NO_TASK })

  const existingCommitTx = (await env.spawns.handle(
    {
      id: 7,
      type: "initProcessCwd",
      contextKey: 123,
      caller: caller(123),
      cwd: "/",
      task: { taskPid: 1 },
    },
    0,
  )) as number
  await env.spawns.handle({ id: 8, type: "commitProcessCwd", txId: existingCommitTx }, 0)
  expect(taskOf(env, 123)).toEqual({ taskPid: 1 })
  expect(env.processTable.requireProcess(123).fds.lockOwnerPid).toBe(1)
  const existingFd = await existing.client.open("/root-locks", { access: "readwrite" })
  await existing.client.fcntlLock(existingFd, { ...RANGE, start: 16n })
  expect(await lockPid(observer.client, observerFd, 16n)).toBe(1)
  await env.processTable.exitProcess(123)
  expect(await lockPid(observer.client, observerFd, 16n)).toBeUndefined()

  // 4. Rejects conflicting taskPid, invalid taskPid, and existing context holding POSIX locks.
  guest(env, 124, { taskPid: 55 })
  await expect(
    env.spawns.handle(
      {
        id: 9,
        type: "initProcessCwd",
        contextKey: 124,
        caller: caller(124),
        cwd: "/",
        task: { taskPid: 1 },
      },
      0,
    ),
  ).rejects.toMatchObject({ errno: Errno.EINVAL })
  await expect(
    env.spawns.handle(
      {
        id: 10,
        type: "initProcessCwd",
        contextKey: 125,
        caller: caller(125),
        cwd: "/",
        task: { taskPid: -1 },
      },
      0,
    ),
  ).rejects.toMatchObject({ errno: Errno.EINVAL })
  const locked = guest(env, 126, undefined)
  const lockedFd = await locked.client.open("/root-locks", { access: "readwrite" })
  await locked.client.fcntlLock(lockedFd, { ...RANGE, start: 32n })
  await expect(
    env.spawns.handle(
      {
        id: 11,
        type: "initProcessCwd",
        contextKey: 126,
        caller: caller(126),
        cwd: "/",
        task: { taskPid: 1 },
      },
      0,
    ),
  ).rejects.toMatchObject({ errno: Errno.EBUSY })
})

test("commitProcessCwd rejects EBUSY on locks, waiters, or pinned I/O acquired after initProcessCwd and rolls back cleanly", async () => {
  const parked = Promise.withResolvers<void>()
  const env = await kernelEnv({ locks: new VfsLockManager({ onWaiterParked: parked.resolve }) })
  const observer = guest(env, 130, { taskPid: 88 })
  await observer.client.mkdir("/before", 0o755)
  await observer.client.mkdir("/target", 0o755)
  const observerFd = await observer.client.open("/commit-locks", {
    access: "readwrite",
    create: true,
  })
  const image = requestedImage("/sbin/init", ["/sbin/init"])

  // 1. Lock acquired between initProcessCwd and commitProcessCwd rejects EBUSY, skips image, and rolls back.
  const ctxA = guest(env, 131, undefined)
  await ctxA.client.chdir("/before")
  const fdA = await ctxA.client.open("/commit-locks", { access: "readwrite" })
  const txA = (await env.spawns.handle(
    {
      id: 20,
      type: "initProcessCwd",
      contextKey: 131,
      caller: caller(131),
      cwd: "/target",
      image,
      task: { taskPid: 1 },
    },
    0,
  )) as number
  await ctxA.client.fcntlLock(fdA, { ...RANGE, start: 0n })
  await expect(
    env.spawns.handle({ id: 21, type: "commitProcessCwd", txId: txA }, 0),
  ).rejects.toMatchObject({ errno: Errno.EBUSY })
  expect(env.processTable.requireProcess(131).taskPid).toBe(NO_TASK)
  expect(env.processTable.requireProcess(131).image).toBeUndefined()
  await env.spawns.handle({ id: 22, type: "rollbackProcessCwd", txId: txA }, 0)
  expect(decoder.decode(await ctxA.client.getcwd())).toBe("/before")
  await env.processTable.exitProcess(131)
  expect(await lockPid(observer.client, observerFd, 0n)).toBeUndefined()

  // 2. In-progress blocking POSIX lock (parked waiter) between init and commit rejects EBUSY and releases cleanly.
  const ctxB = guest(env, 132, undefined)
  await ctxB.client.chdir("/before")
  const fdB = await ctxB.client.open("/commit-locks", { access: "readwrite" })
  await observer.client.fcntlLock(observerFd, { ...RANGE, start: 16n })
  const txB = (await env.spawns.handle(
    {
      id: 23,
      type: "initProcessCwd",
      contextKey: 132,
      caller: caller(132),
      cwd: "/target",
      image,
      task: { taskPid: 1 },
    },
    0,
  )) as number
  const pendingLock = ctxB.client.fcntlLock(fdB, { ...RANGE, start: 16n, wait: true })
  await parked.promise
  await expect(
    env.spawns.handle({ id: 24, type: "commitProcessCwd", txId: txB }, 0),
  ).rejects.toMatchObject({ errno: Errno.EBUSY })
  expect(env.processTable.requireProcess(132).taskPid).toBe(NO_TASK)
  await env.spawns.handle({ id: 25, type: "rollbackProcessCwd", txId: txB }, 0)
  expect(decoder.decode(await env.processTable.getcwd(132))).toBe("/before")
  await observer.client.fcntlLock(observerFd, { ...RANGE, start: 16n, type: "unlock" })
  await pendingLock
  expect(decoder.decode(await ctxB.client.getcwd())).toBe("/before")
  expect(await lockPid(observer.client, observerFd, 16n)).toBe(0)
  await env.processTable.exitProcess(132)
  expect(await lockPid(observer.client, observerFd, 16n)).toBeUndefined()

  // 3. Pinned FD I/O or staged deferred lock release between init and commit rejects EBUSY.
  const ctxC = guest(env, 133, undefined)
  const fdC = await ctxC.client.open("/commit-locks", { access: "readwrite" })
  const txC = (await env.spawns.handle(
    {
      id: 26,
      type: "initProcessCwd",
      contextKey: 133,
      caller: caller(133),
      cwd: "/target",
      task: { taskPid: 1 },
    },
    0,
  )) as number
  const ofdC = env.processTable.requireProcess(133).fds.get(fdC)!.ofd
  ofdC.pinIo()
  try {
    await expect(
      env.spawns.handle({ id: 27, type: "commitProcessCwd", txId: txC }, 0),
    ).rejects.toMatchObject({ errno: Errno.EBUSY })
  } finally {
    await ofdC.unpinIo()
  }
  const fdsC = env.processTable.requireProcess(133).fds
  fdsC.setStaged(true)
  await fdsC.close(fdC)
  await expect(
    env.spawns.handle({ id: 28, type: "commitProcessCwd", txId: txC }, 0),
  ).rejects.toMatchObject({ errno: Errno.EBUSY })
  fdsC.commitStaged()
  await env.spawns.handle({ id: 29, type: "rollbackProcessCwd", txId: txC }, 0)
  expect(env.processTable.requireProcess(133).taskPid).toBe(NO_TASK)

  // 4. Exited / replaced context before commit with task binding rejects ESRCH instead of silently succeeding.
  const txD = (await env.spawns.handle(
    {
      id: 30,
      type: "initProcessCwd",
      contextKey: 134,
      caller: caller(134),
      cwd: "/",
      task: { taskPid: 1 },
    },
    0,
  )) as number
  await env.processTable.exitProcess(134)
  await expect(
    env.spawns.handle({ id: 31, type: "commitProcessCwd", txId: txD }, 0),
  ).rejects.toMatchObject({ errno: Errno.ESRCH })
  await env.spawns.handle({ id: 32, type: "rollbackProcessCwd", txId: txD }, 0)
})
