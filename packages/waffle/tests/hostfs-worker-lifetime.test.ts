import { afterEach, expect, test } from "bun:test"
import { readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { nodeHostMounts } from "../adapter/node-host-mounts.js"
import { VfsEngine } from "../vfs/engine.js"
import { Errno } from "../vfs/errno.js"
import { HostDirectoryDriver } from "../vfs/hostfs/driver.js"
import type { MountSpec } from "../vfs/public/types.js"
import { ROOT_CALLER, type MountInfo } from "../vfs/types.js"
import { VfsKernelWorkerHost, type KernelWorkerHostOptions } from "../vfs/worker/kernel-worker.js"
import { KernelRequestType as Op, type KernelWorkerMountConfig } from "../vfs/worker/protocol.js"
import { catalogMountHarness } from "./fixtures/catalog-mount-harness.js"
import { createS2a2KernelEnv } from "./fixtures/s2a2-harness.js"
import { hostCallsWith, rejectsWith } from "./support/hostfs-harness.js"
import { makeHostScratch } from "./support/host-tree.js"

const { cleanup, releases } = catalogMountHarness(afterEach)
const linux = test.skipIf(process.platform !== "linux")
const root = { at: "/", type: "tmpfs" } as const
function directory() {
  const scratch = makeHostScratch()
  cleanup.push(scratch.remove)
  return { type: "host", at: "/work", hostPath: scratch.path } as const
}

function kernel(hostDirectories?: KernelWorkerHostOptions["hostDirectories"]) {
  const engine = new VfsEngine()
  const host = new VfsKernelWorkerHost(undefined, {
    createEngine: () => engine,
    ...(hostDirectories ? { hostDirectories } : {}),
  })
  cleanup.push(() => host.dispose())
  let id = 0
  return {
    engine,
    host,
    async init(...mounts: KernelWorkerMountConfig[]) {
      return (await host.handleRequest({ id: ++id, type: Op.INIT, config: { mounts } })).response
    },
    async add(spec: Extract<MountSpec, { type: "host" }>) {
      return (await host.handleRequest({ id: ++id, type: Op.MOUNT_ADD, spec })).response
    },
  }
}

test("the generic kernel refuses host directories before creating a mount point", async () => {
  const spec = directory()
  const k = kernel()
  expect(await k.init(root)).toMatchObject({ ok: true })
  expect(await k.add(spec)).toMatchObject({
    errno: Errno.ENOTSUP,
    message: expect.stringContaining("nodeWorkers()"),
  })
  expect(await k.add({ ...spec, at: "//" })).toMatchObject({ errno: Errno.EINVAL })
  await rejectsWith(k.engine.statPath(spec.at), Errno.ENOENT)
  expect(await kernel().init(root, spec)).toMatchObject({ errno: Errno.ENOTSUP })
})

linux("startup validates both the root and backing count before opening anything", async () => {
  const spec = directory()
  let opens = 0
  const make = () =>
    kernel(() =>
      nodeHostMounts(async (path, options) => {
        opens++
        return HostDirectoryDriver.open(path, options)
      }),
    )
  for (const at of ["/", "//", "/./", "/work/.."]) {
    expect(await make().init(root, spec, { ...spec, at })).toMatchObject({ errno: Errno.EINVAL })
  }
  expect(await make().init(root, spec, directory())).toMatchObject({ errno: Errno.EBUSY })
  const k = make()
  await k.init(root)
  for (const invalid of [{ at: "/" }, { hostPath: "relative" }, { owner: { uid: -1, gid: 0 } }]) {
    expect(await k.add({ ...spec, ...invalid })).toMatchObject({ errno: Errno.EINVAL })
  }
  expect(opens).toBe(0)
  expect(readdirSync(spec.hostPath)).toEqual([])
})

linux(
  "a failed later startup mount releases the earlier host attachment before replying",
  async () => {
    let driver!: HostDirectoryDriver
    const k = kernel(() =>
      nodeHostMounts(async (path, options) => {
        driver = await HostDirectoryDriver.open(path, options)
        return driver
      }),
    )
    const spec = directory()
    const reply = await k.init(root, spec, root)
    expect(reply).toMatchObject({ errno: Errno.EBUSY })
    expect(await driver.hostDescriptorCount()).toBe(0)
    expect(k.engine.listMounts().some((mount) => mount.type === spec.type)).toBe(false)
  },
)

linux("losing opens have no mount point and cancellation releases a late driver", async () => {
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  releases.push(resume.resolve)
  let driver!: HostDirectoryDriver
  const k = kernel(() =>
    nodeHostMounts(async (path, options) => {
      entered.resolve()
      await resume.promise
      driver = await HostDirectoryDriver.open(path, options)
      return driver
    }),
  )
  const spec = directory()
  await k.init(root)
  const pending = k.add(spec)
  await entered.promise
  const other = { ...directory(), at: "/other" }
  expect(await k.add(other)).toMatchObject({ errno: Errno.EBUSY })
  await rejectsWith(k.engine.statPath(other.at), Errno.ENOENT)
  const disposal = k.host.dispose()
  resume.resolve()
  expect(await pending).toMatchObject({ errno: Errno.ECANCELED })
  await disposal
  expect(await driver.hostDescriptorCount()).toBe(0)
  await rejectsWith(k.engine.statPath(spec.at), Errno.ENOENT)
})

linux("a detached guest file holds the only backing until its last close", async () => {
  const spec = directory()
  writeFileSync(join(spec.hostPath, "file"), "x")
  const env = await createS2a2KernelEnv()
  cleanup.push(() => env.dispose())
  const mounts = nodeHostMounts()
  const open = () => mounts.mount(env.engine, spec, new AbortController().signal)
  const mount = await open()
  const { client } = env.attachGuest(ROOT_CALLER)
  const fd = await client.open("/work/file", { access: "read" })
  await rejectsWith(env.engine.unmount(mount.id), Errno.EBUSY)
  await env.engine.unmount(mount.id, { detach: true })
  await rejectsWith(open(), Errno.EBUSY)
  const into = new Uint8Array(1)
  expect(await client.read(fd, into)).toBe(1)
  expect(new TextDecoder().decode(into)).toBe("x")
  await client.closeFd(fd)
  await env.processTable.requireProcess(ROOT_CALLER.contextKey).fds.reclaimed()
  const again = await open()
  await env.engine.unmount(again.id)
  await mounts.drain()
})

linux("disposal joins the last host watch release after a lazy detach", async () => {
  const closing = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const joining = Promise.withResolvers<void>()
  let closed = false
  releases.push(resume.resolve)
  const calls = hostCallsWith(({ base }) => ({
    async close(handle) {
      closing.resolve()
      await resume.promise
      await base.close(handle)
      closed = true
    },
  }))
  let driver!: HostDirectoryDriver
  const loader = nodeHostMounts(async (path, options) => {
    driver = await HostDirectoryDriver.open(path, { ...options, calls })
    return driver
  })
  const k = kernel(() => ({
    ...loader,
    drain() {
      joining.resolve()
      return loader.drain()
    },
  }))
  const spec = directory()
  const init = await k.init(root, spec)
  if (!init.ok) throw new Error(init.message)
  const { mounts } = init.result as { mounts: MountInfo[] }
  const mountId = mounts.find((mount) => mount.type === spec.type)!.id
  const watch = await k.host.handleRequest({ id: 2, type: Op.WATCH_OPEN, path: spec.at })
  expect(watch.response.ok).toBe(true)
  const detached = await k.host.handleRequest({
    id: 3,
    type: Op.MOUNT_REMOVE,
    mountId,
    detach: true,
  })
  expect(detached.response.ok).toBe(true)
  await closing.promise
  expect(await k.add(spec)).toMatchObject({ errno: Errno.EBUSY })
  const dispose = k.host.handleRequest({ id: 4, type: Op.DISPOSE }).then(({ response }) => ({
    response,
    closedAtReply: closed,
  }))
  try {
    expect(await Promise.race([joining.promise, dispose])).toBeUndefined()
    expect(await k.add(spec)).toMatchObject({ errno: Errno.EBADF })
    expect(closed).toBe(false)
  } finally {
    resume.resolve()
  }
  expect(await dispose).toMatchObject({ response: { ok: true }, closedAtReply: true })
  expect(await driver.hostDescriptorCount()).toBe(0)
})

linux("host mounts are private to the kernel and bind aliases keep the backing", async () => {
  const spec = directory()
  const first = kernel(nodeHostMounts)
  const second = kernel(nodeHostMounts)
  expect(await first.init(root, spec)).toMatchObject({ ok: true })
  expect(await second.init(root, spec)).toMatchObject({ ok: true })
  const mount = first.engine.listMounts().find((m) => m.type === spec.type)!
  const source = await first.engine.openRoot(spec.at)
  const alias = await first.engine.bindMount(source, "/alias", {
    readOnly: true,
    createMountPoint: true,
  })
  await source.close()
  await first.engine.unmount(mount.id)
  expect(await first.add(spec)).toMatchObject({ errno: Errno.EBUSY })
  await rejectsWith(
    first.engine.openPath("/alias/blocked", { access: "write", create: true }),
    Errno.EROFS,
  )
  await first.engine.unmount(alias.id)
  expect(await first.add(spec)).toMatchObject({ ok: true })
  expect(readdirSync(spec.hostPath)).toEqual([])
})

linux("host options are projected and a failed acquisition returns the slot", async () => {
  const spec = directory()
  writeFileSync(join(spec.hostPath, "tool"), "x", { mode: 0o755 })
  let driver!: HostDirectoryDriver
  const k = kernel(() =>
    nodeHostMounts(async (path, options) => {
      driver = await HostDirectoryDriver.open(path, options)
      return driver
    }),
  )
  await k.init(root)
  expect(await k.add({ ...spec, hostPath: join(spec.hostPath, "missing") })).toMatchObject({
    errno: Errno.ENOENT,
  })
  await rejectsWith(k.engine.statPath(spec.at), Errno.ENOENT)
  const owner = { uid: 42, gid: 43 }
  const supplied = {
    ...spec,
    readOnly: true,
    noexec: true,
    owner,
    maxHostDescriptors: 1,
    calls: {},
  }
  expect(await k.add(supplied)).toMatchObject({ ok: true })
  const tool = "/work/tool"
  expect(await k.engine.statPath(tool)).toMatchObject(owner)
  await rejectsWith(k.engine.openPath(tool, { access: "write" }), Errno.EROFS)
  await rejectsWith(k.engine.acquireExecutableLease(tool), Errno.EACCES)
  expect(JSON.stringify(k.engine.listMounts())).not.toContain(spec.hostPath)
  await k.host.dispose()
  expect(await driver.hostDescriptorCount()).toBe(0)
})

linux("an unpublished driver closes when attachment loses its mount point", async () => {
  const spec = directory()
  let driver!: HostDirectoryDriver
  const k = kernel()
  await k.init(root)
  const loader = nodeHostMounts(async (path, options) => {
    driver = await HostDirectoryDriver.open(path, options)
    const file = await k.engine.openPath(spec.at, { access: "write", create: true })
    await file.close()
    return driver
  })
  await rejectsWith(loader.mount(k.engine, spec, new AbortController().signal), Errno.EEXIST)
  await loader.drain()
  expect(await driver.hostDescriptorCount()).toBe(0)
})

test("an unsupported Node platform refuses a host mount before loading", async () => {
  const k = kernel(() => ({ ...nodeHostMounts(), platform: "darwin" }))
  expect(await k.init(root, directory())).toMatchObject({
    errno: Errno.ENOTSUP,
    message: expect.stringContaining("darwin"),
  })
})

linux("a failed init preserves its original errno if terminal cleanup also fails", async () => {
  const k = kernel(() => ({
    ...nodeHostMounts(),
    async drain() {
      throw new Error("cleanup witness")
    },
  }))
  const result = await k.init(root, directory(), root)
  expect(result).toMatchObject({
    errno: Errno.EBUSY,
    message: expect.stringContaining("cleanup witness"),
  })
})

linux("disposal retires the primary and its bind through one driver close", async () => {
  const spec = directory()
  let closes = 0
  const calls = hostCallsWith(({ base }) => ({
    async close(handle) {
      closes++
      await base.close(handle)
    },
  }))
  const k = kernel(() =>
    nodeHostMounts((path, options) => HostDirectoryDriver.open(path, { ...options, calls })),
  )
  await k.init(root, spec)
  const source = await k.engine.openRoot(spec.at)
  await k.engine.bindMount(source, "/alias", { readOnly: false, createMountPoint: true })
  await source.close()
  const before = closes
  await k.host.dispose()
  expect(closes - before).toBe(1)
  expect(k.engine.listMounts().map((m) => m.type)).toEqual([root.type])
})
