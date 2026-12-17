import { afterEach, describe, expect, test } from "bun:test"
import { FileSeal } from "../core/wasi/memfd-seals.js"
import { SEM_FILE_BYTES, SEM_NSEMS_MAX, SEM_VALUE_MAX } from "../core/wasi/semaphore-constants.js"
import { Errno } from "../vfs/errno.js"
import { LAST_SEMAPHORE_ID, ProcessSemaphores } from "../vfs/shared/process-semaphores.js"
import { TmpfsBudget, TmpfsDriver } from "../vfs/tmpfs.js"
import { VfsOpcode } from "../vfs/transport/lane-layout.js"
import type { VfsGuestClient } from "../vfs/transport/index.js"
import {
  BLOCK_SIZE,
  MutationKind,
  ROOT_CALLER,
  type CallerContext,
  type InodeId,
} from "../vfs/types.js"
import { createKernelEnv, type KernelEnv } from "./helpers/authority-kernel-env.js"

const ROOT: Omit<CallerContext, "contextKey"> = { uid: 0, gid: 0, umask: 0o022 }
const PARENT = 100
const CHILD = 200
const CHILD_PID = 1200
/** The authority lane a staged child answers to. */
const AUTHORITY = 1

const environments: KernelEnv[] = []

afterEach(async () => {
  while (environments.length > 0) await environments.pop()?.dispose()
})

async function kernel(): Promise<KernelEnv> {
  const env = await createKernelEnv()
  environments.push(env)
  return env
}

/** The file musl's `sem_open` writes: the count, then the rest of a `sem_t`. */
function semaphoreFile(count: number, length = SEM_FILE_BYTES): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(length)
  new DataView(bytes.buffer).setUint32(0, count, true)
  return bytes
}

/** The raw requests of one process, with each failure as its errno. */
function semaphores(client: VfsGuestClient) {
  const call = async (opcode: number, target: number, token = 0) => {
    const { errno, res } = await client.invokeAsync(opcode, 0, BigInt(target), BigInt(token), 0n)
    return { errno, value: Number(res) }
  }
  return {
    attach: (fd: number) => call(VfsOpcode.SEM_ATTACH, fd),
    detach: async (id: number) => (await call(VfsOpcode.SEM_DETACH, id)).errno,
    take: async (id: number, token = 0) => (await call(VfsOpcode.SEM_TAKE, id, token)).errno,
    post: async (id: number) => (await call(VfsOpcode.SEM_POST, id)).errno,
    value: (id: number) => call(VfsOpcode.SEM_VALUE, id),
  }
}

function attachProcess(env: KernelEnv, contextKey: number, table?: SharedArrayBuffer) {
  const { client, laneId, slotTable } = env.attachGuest({ ...ROOT, contextKey }, table)
  return { client, laneId, slotTable, sem: semaphores(client) }
}

type Process = ReturnType<typeof attachProcess>

async function openFile(client: VfsGuestClient, path: string, content: Uint8Array) {
  const fd = await client.open(path, { access: "readwrite", create: true })
  await client.write(fd, content, 0n)
  return fd
}

async function openSemaphore(
  { client, sem }: Pick<Process, "client" | "sem">,
  path: string,
  count: number,
): Promise<{ readonly fd: number; readonly id: number }> {
  const fd = await openFile(client, path, semaphoreFile(count))
  const { errno, value } = await sem.attach(fd)
  expect(errno).toBe(0)
  return { fd, id: value }
}

describe("a named semaphore's count", () => {
  test("is the file's first word, for every process that opened the file", async () => {
    const env = await kernel()
    const a = attachProcess(env, PARENT)
    const b = attachProcess(env, CHILD)
    const { fd, id } = await openSemaphore(a, "/sem.shared", 1)
    const other = await openSemaphore(b, "/sem.shared", 1)

    expect(await a.sem.take(id)).toBe(0)
    expect(await b.sem.value(other.id)).toEqual({ errno: 0, value: 0 })
    expect(await b.sem.take(other.id)).toBe(Errno.EAGAIN)
    expect(await b.sem.post(other.id)).toBe(0)
    expect(await b.sem.post(other.id)).toBe(0)
    expect(await a.sem.value(id)).toEqual({ errno: 0, value: 2 })

    const read = new Uint8Array(SEM_FILE_BYTES)
    await a.client.read(fd, read, 0n)
    expect(read).toEqual(semaphoreFile(2))
  })

  test("outlives the descriptor, the name and the other process", async () => {
    const env = await kernel()
    const a = attachProcess(env, PARENT)
    const b = attachProcess(env, CHILD)
    const { fd, id } = await openSemaphore(a, "/sem.kept", 0)
    const other = await openSemaphore(b, "/sem.kept", 0)
    await a.client.closeFd(fd)
    await b.client.closeFd(other.fd)
    await a.client.unlink("/sem.kept")

    expect(await b.sem.post(other.id)).toBe(0)
    await env.processTable.retireContext(CHILD)
    expect(await a.sem.take(id)).toBe(0)
    expect(await a.sem.detach(id)).toBe(0)
    expect(await a.sem.take(id)).toBe(Errno.EINVAL)
  })

  test("stops at SEM_VALUE_MAX", async () => {
    const env = await kernel()
    const { client, sem } = attachProcess(env, PARENT)
    const { fd, id } = await openSemaphore({ client, sem }, "/sem.max", SEM_VALUE_MAX - 1)
    expect(await sem.post(id)).toBe(0)
    expect(await sem.post(id)).toBe(Errno.EOVERFLOW)
    expect(await sem.value(id)).toEqual({ errno: 0, value: SEM_VALUE_MAX })

    // Whoever may write the file can put any count there; none may become a huge supply of units.
    await client.write(fd, semaphoreFile(0xffff_ffff), 0n)
    expect(await sem.take(id)).toBe(Errno.EINVAL)
    expect(await sem.post(id)).toBe(Errno.EINVAL)
    expect((await sem.value(id)).errno).toBe(Errno.EINVAL)
    await client.write(fd, semaphoreFile(1), 0n)
    expect(await sem.take(id)).toBe(0)
  })

  test("follows a truncate and a regrown file", async () => {
    const env = await kernel()
    const { client, sem } = attachProcess(env, PARENT)
    const { fd, id } = await openSemaphore({ client, sem }, "/sem.cut", 3)
    await client.ftruncate(fd, 0n)
    expect(await sem.take(id)).toBe(Errno.EINVAL)
    expect(await sem.post(id)).toBe(Errno.EINVAL)
    await client.ftruncate(fd, BigInt(SEM_FILE_BYTES))
    expect(await sem.take(id)).toBe(Errno.EAGAIN)
    expect(await sem.post(id)).toBe(0)
    expect(await sem.take(id)).toBe(0)
  })
})

describe("attaching", () => {
  test("refuses what cannot hold a semaphore", async () => {
    const env = await kernel()
    const { client, sem } = attachProcess(env, PARENT)
    const short = await openFile(client, "/short", semaphoreFile(1, SEM_FILE_BYTES - 1))
    expect((await sem.attach(short)).errno).toBe(Errno.EINVAL)
    await client.mkdir("/directory")
    const directory = await client.open("/directory", { access: "read", directory: true })
    expect((await sem.attach(directory)).errno).toBe(Errno.EACCES)
    const full = await openFile(client, "/full", semaphoreFile(1))
    const readOnly = await client.open("/full", { access: "read" })
    const writeOnly = await client.open("/full", { access: "write" })
    expect((await sem.attach(readOnly)).errno).toBe(Errno.EACCES)
    expect((await sem.attach(writeOnly)).errno).toBe(Errno.EACCES)
    await client.closeFd(full)
    expect((await sem.attach(full)).errno).toBe(Errno.EBADF)
  })

  test("gives ids that reach nothing else and are not used again", async () => {
    const env = await kernel()
    const a = attachProcess(env, PARENT)
    const b = attachProcess(env, CHILD)
    const { fd, id } = await openSemaphore(a, "/sem.ids", 1)
    for (const wrong of [0, id + 1, 0x7fff_ffff, 0xffff_ffff]) {
      expect(await a.sem.take(wrong)).toBe(Errno.EINVAL)
      expect(await a.sem.post(wrong)).toBe(Errno.EINVAL)
      expect((await a.sem.value(wrong)).errno).toBe(Errno.EINVAL)
      expect(await a.sem.detach(wrong)).toBe(Errno.EINVAL)
    }
    // Another process has no semaphore under this id, and none at all yet.
    expect(await b.sem.take(id)).toBe(Errno.EINVAL)
    expect(await b.sem.detach(id)).toBe(Errno.EINVAL)

    expect(await a.sem.detach(id)).toBe(0)
    const again = await a.sem.attach(fd)
    expect(again.errno).toBe(0)
    expect(again.value).not.toBe(id)
    expect(await a.sem.take(id)).toBe(Errno.EINVAL)
    expect(await a.sem.take(again.value)).toBe(0)
  })

  test("stops at SEM_NSEMS_MAX and leaves the descriptor table alone", async () => {
    const env = await kernel()
    const { client, sem } = attachProcess(env, PARENT)
    const { fd, id } = await openSemaphore({ client, sem }, "/sem.many", 0)
    for (let held = 1; held < SEM_NSEMS_MAX; held++) expect((await sem.attach(fd)).errno).toBe(0)
    expect((await sem.attach(fd)).errno).toBe(Errno.EMFILE)

    const next = await client.open("/after", { access: "readwrite", create: true })
    expect(next).toBe(fd + 1)
    expect(await sem.detach(id)).toBe(0)
    expect((await sem.attach(fd)).errno).toBe(0)
  })

  test("keeps the mount busy until the process ends", async () => {
    const env = await kernel()
    const { client, sem } = attachProcess(env, PARENT)
    await client.mkdir("/mnt")
    const { id: mount } = await env.engine.mount({
      at: "/mnt",
      driver: new TmpfsDriver(),
      type: "tmpfs",
    })
    const { fd } = await openSemaphore({ client, sem }, "/mnt/sem.held", 0)
    await client.closeFd(fd)
    await expect(env.engine.unmount(mount)).rejects.toMatchObject({ errno: Errno.EBUSY })
    await env.processTable.retireContext(PARENT)
    await env.engine.unmount(mount)
  })
})

describe("a process that is created or replaced", () => {
  async function parentWithSemaphore() {
    const env = await kernel()
    const parent = attachProcess(env, PARENT)
    const { id } = await openSemaphore(parent, "/sem.family", 1)
    const context = env.processTable.requireProcess(PARENT)
    return { env, parent, id, context }
  }

  /** The child shares the semaphore, and neither process's close takes it from the other. */
  async function expectShared(
    { env, parent, id }: Awaited<ReturnType<typeof parentWithSemaphore>>,
    childTable?: SharedArrayBuffer,
  ): Promise<void> {
    const child = attachProcess(env, CHILD, childTable)
    expect(await child.sem.take(id)).toBe(0)
    expect(await parent.sem.take(id)).toBe(Errno.EAGAIN)
    expect(await parent.sem.post(id)).toBe(0)
    expect(await child.sem.detach(id)).toBe(0)
    expect(await parent.sem.take(id)).toBe(0)

    // The next id is copied too, so a semaphore opened later is not mistaken for a shared one.
    const own = await openSemaphore(child, "/sem.own", 1)
    expect(own.id).toBe(id + 1)
    expect(await parent.sem.take(own.id)).toBe(Errno.EINVAL)
  }

  test("a forked child keeps the semaphores", async () => {
    const family = await parentWithSemaphore()
    const { env, parent, context } = family
    env.processTable.enterForkChild(PARENT, context.incarnation, CHILD, CHILD_PID, AUTHORITY)
    // Until it execs, this child runs on its parent's descriptor table.
    await expectShared(family, parent.slotTable)
  })

  test("a child staged as a whole-table fork keeps the semaphores", async () => {
    const family = await parentWithSemaphore()
    await family.env.processTable.stageContext({
      parentContextKey: PARENT,
      childContextKey: CHILD,
      port: AUTHORITY,
      task: { taskPid: CHILD_PID },
      dropCloexec: false,
    })
    await expectShared(family)
  })

  test("a child staged from a fork snapshot keeps the semaphores", async () => {
    const family = await parentWithSemaphore()
    await family.env.processTable.stageContext({
      parentContextKey: PARENT,
      childContextKey: CHILD,
      port: AUTHORITY,
      task: { taskPid: CHILD_PID },
      dropCloexec: false,
      forkSnapshot: true,
    })
    await expectShared(family)
  })

  test.each([
    ["posix_spawn", false],
    ["exec", true],
  ] as const)("%s starts without semaphores", async (_name, sameTask) => {
    const { env, parent, id } = await parentWithSemaphore()
    await env.processTable.stageContext({
      parentContextKey: PARENT,
      childContextKey: CHILD,
      port: AUTHORITY,
      ...(sameTask ? {} : { task: { taskPid: CHILD_PID } }),
      sameTask,
      dropCloexec: true,
    })
    const next = attachProcess(env, CHILD)
    expect(await next.sem.take(id)).toBe(Errno.EINVAL)
    expect((await openSemaphore(next, "/sem.family", 1)).id).toBe(1)
    expect(await parent.sem.take(id)).toBe(0)
  })
})

describe("waiters", () => {
  test("every waiter wakes for a post, and only an enrolled one stays", async () => {
    const env = await kernel()
    const waiter = attachProcess(env, PARENT)
    const rival = attachProcess(env, CHILD)
    const poster = attachProcess(env, CHILD + 1)
    const { id } = await openSemaphore(waiter, "/sem.wait", 0)
    const rivalId = (await openSemaphore(rival, "/sem.wait", 0)).id
    const { id: posterId } = await openSemaphore(poster, "/sem.wait", 0)
    const { waiters } = env.processTable.requireProcess(PARENT).semaphores!.tryTake(id)!

    expect(await waiter.sem.take(id, 1)).toBe(Errno.EAGAIN)
    expect(await waiter.sem.take(id, 1)).toBe(Errno.EAGAIN)
    expect(await rival.sem.take(rivalId, 1)).toBe(Errno.EAGAIN)
    expect(waiters.size).toBe(2)
    // A try enrolls nothing.
    expect(await rival.sem.take(rivalId)).toBe(Errno.EAGAIN)
    expect(waiters.size).toBe(2)

    expect(await poster.sem.post(posterId)).toBe(0)
    expect(await waiter.sem.take(id, 1)).toBe(0)
    expect(waiters.size).toBe(1)
    expect(await rival.sem.take(rivalId, 1)).toBe(Errno.EAGAIN)

    // A killed waiter takes its enrollment along.
    await env.processTable.retireContext(CHILD)
    env.dispatcher.detachLane(rival.laneId)
    expect(waiters.size).toBe(0)
  })
})

describe("the tmpfs file of a semaphore", () => {
  const FILE_PAGES = 4

  async function write(driver: TmpfsDriver, inode: InodeId, bytes: Uint8Array): Promise<void> {
    await driver.apply(ROOT_CALLER, {
      kind: MutationKind.WRITE,
      inode,
      offset: 0n,
      bytes,
      append: false,
    })
  }

  async function semaphoreOn(budget: TmpfsBudget, count = 0) {
    const driver = new TmpfsDriver({ budget })
    const { ino } = driver.createAnonymousFile(ROOT_CALLER, true)
    await write(driver, ino, semaphoreFile(count))
    driver.semaphores.attach(ino)
    return { driver, inode: ino }
  }

  function fill(budget: TmpfsBudget): void {
    budget.reserve(budget.available)
  }

  test("takes posts on a full filesystem, also while a captured revision shares its page", async () => {
    const budget = new TmpfsBudget(FILE_PAGES * BLOCK_SIZE)
    const { driver, inode } = await semaphoreOn(budget)
    fill(budget)
    driver.semaphores.store(inode, 1)
    expect(budget.used).toBe(budget.maxBytes)

    const revision = await driver.captureRevision(ROOT_CALLER, inode)
    driver.semaphores.store(inode, 2)
    driver.semaphores.store(inode, 3)
    // One page for the one live revision, however many posts follow.
    expect(budget.used).toBe(budget.maxBytes + BLOCK_SIZE)
    expect(driver.semaphores.count(inode)).toBe(3)
    const [page] = await driver.readPages(revision, 0n, 1)
    expect(new DataView(page!.buffer, page!.byteOffset).getUint32(0, true)).toBe(1)

    driver.releaseRevision(revision)
    expect(budget.used).toBe(budget.maxBytes)
  })

  test("keeps its count writable whatever seals the file gets", async () => {
    const { driver, inode } = await semaphoreOn(new TmpfsBudget(FILE_PAGES * BLOCK_SIZE), 1)
    driver.retainOpen(inode)
    expect(() => driver.addSeals(inode, FileSeal.WRITE)).toThrow(
      expect.objectContaining({ errno: Errno.EBUSY }),
    )
    driver.addSeals(inode, FileSeal.FUTURE_WRITE)
    driver.semaphores.store(inode, 2)
    expect(driver.semaphores.count(inode)).toBe(2)
    driver.semaphores.release(inode)
    driver.addSeals(inode, FileSeal.WRITE)
    expect(() => driver.semaphores.attach(inode)).toThrow(
      expect.objectContaining({ errno: Errno.EPERM }),
    )
  })

  test("stops at the last id a word can carry, without holding the mount", async () => {
    const { driver, inode } = await semaphoreOn(new TmpfsBudget(FILE_PAGES * BLOCK_SIZE))
    const mounts = { held: 0 }
    const engine = {
      retainTmpfsMountRef: () => {
        mounts.held++
        return driver
      },
      releaseTmpfsMountRef: async () => {
        mounts.held--
      },
    }
    const file = { mountId: "tmp", inode }
    const table = new ProcessSemaphores(engine, LAST_SEMAPHORE_ID)
    expect(await table.attach(file)).toBe(LAST_SEMAPHORE_ID)
    expect(mounts.held).toBe(1)

    await expect(table.attach(file)).rejects.toMatchObject({ errno: Errno.EMFILE })
    expect(mounts.held).toBe(1)
    await table.detach(LAST_SEMAPHORE_ID)
    expect(mounts.held).toBe(0)
    // Only the attachment the helper made is left on the file.
    driver.semaphores.release(inode)
    expect(() => driver.semaphores.count(inode)).toThrow()
  })

  test("is freed when the last process closes the semaphore", async () => {
    const budget = new TmpfsBudget(FILE_PAGES * BLOCK_SIZE)
    const { driver, inode } = await semaphoreOn(budget, 1)
    driver.semaphores.retain(inode)
    driver.semaphores.release(inode)
    expect(driver.semaphores.count(inode)).toBe(1)
    driver.semaphores.release(inode)
    expect(() => driver.semaphores.count(inode)).toThrow()
  })
})
