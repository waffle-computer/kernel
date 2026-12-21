import { expect, test } from "bun:test"
import { VfsEngine } from "../vfs/engine.js"
import { Errno } from "../vfs/errno.js"
import { PublicRootedHandle } from "../vfs/public/handles.js"
import type { RootedFilesystem } from "../vfs/public/types.js"
import { TmpfsBudget, TmpfsDriver } from "../vfs/tmpfs.js"
import { RemoteMethod } from "../vfs/worker/protocol.js"
import { RemoteObjectClient } from "../vfs/worker/remote-client.js"
import { RemoteObjectTable } from "../vfs/worker/remote-objects.js"

const content = new TextEncoder().encode("saved")

async function remoteRoot() {
  const driver = new TmpfsDriver({ budget: new TmpfsBudget(1024 * 1024), rootMode: 0o755 })
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver })
  const local = new PublicRootedHandle(
    Symbol(),
    engine,
    await engine.openRoot("/"),
    driver,
    new Map(),
  )
  const table = new RemoteObjectTable()
  const transfers: (readonly Transferable[] | undefined)[] = []
  const client = new RemoteObjectClient((id, method, args, transfer) => {
    transfers.push(transfer)
    return table.call(id, method, args)
  })
  const root = client.revive(table.encode(local)) as RootedFilesystem
  return {
    root,
    client,
    table,
    transfers,
    async [Symbol.asyncDispose]() {
      await table.closeAll()
      await driver.release()
    },
  }
}

for (const method of [RemoteMethod.REPLACE_FILE, RemoteMethod.REPLACE_CONTENT] as const) {
  test(method + " releases only the stage consumed by a successful publication", async () => {
    await using remote = await remoteRoot()
    const { root, table, client } = remote
    const stage = await root.stageFile()
    const handle = client.handleOf(stage)
    const abort = stage.abort
    await stage.write(content)
    await stage.finish()
    const publish = (path: string) =>
      method === RemoteMethod.REPLACE_FILE
        ? root.replaceFile(path, stage, { operation: path, durability: "visible" })
        : root.replaceContent(path, stage, { operation: path, durability: "visible" })
    await expect(publish("missing/file")).rejects.toMatchObject({ errno: Errno.ENOENT })
    expect(table.get(handle)).toBeDefined()
    const file = await root.open("saved", { access: "write", create: true })
    await file.close()
    await publish("saved")
    expect(() => table.get(handle)).toThrow("Unknown or released kernel object")
    await abort()
    expect((await root.readFile("saved")).bytes).toEqual(content)
    await root.close()
  })
}

test("Uint8Array replaceFile/replaceContent transfers exact-size private buffers and never releases stage handles", async () => {
  await using remote = await remoteRoot()
  const { root, table, client, transfers } = remote
  const rootHandle = client.handleOf(root)
  const backing = new Uint8Array(4096)
  backing.set(content, 100)
  const subview = backing.subarray(100, 100 + content.byteLength)

  transfers.length = 0
  await root.replaceFile("direct.txt", subview, {
    operation: "op-direct",
    durability: "visible",
    mode: 0o600,
  })
  expect(table.get(rootHandle)).toBeDefined()
  expect(backing.buffer.byteLength).toBe(4096)
  expect(transfers).toHaveLength(1)
  expect(transfers[0]).toHaveLength(1)
  const transferredBuf = transfers[0]![0] as ArrayBuffer
  expect(transferredBuf).not.toBe(backing.buffer)
  expect(transferredBuf.byteLength).toBe(content.byteLength)
  expect((await root.readFile("direct.txt")).bytes).toEqual(content)

  const nextBytes = new TextEncoder().encode("updated")
  transfers.length = 0
  await root.replaceContent("direct.txt", nextBytes, {
    operation: "op-content",
    durability: "visible",
  })
  expect(table.get(rootHandle)).toBeDefined()
  expect(transfers).toHaveLength(1)
  expect(transfers[0]).toHaveLength(1)
  expect((transfers[0]![0] as ArrayBuffer).byteLength).toBe(nextBytes.byteLength)
  expect((await root.readFile("direct.txt")).bytes).toEqual(nextBytes)
  await root.close()
})
