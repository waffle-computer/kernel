import { OpenAccess } from "../../core/open-access.js"
import { DiskfsDriver, FaultingMemoryDisk } from "../../vfs/diskfs/index.js"
import type { ExtentWriteBatchItem } from "../../vfs/diskfs/disk.js"
import { VfsEngine } from "../../vfs/engine.js"
import { PublicRootedHandle } from "../../vfs/public/handles.js"
import { TmpfsDriver } from "../../vfs/tmpfs.js"
import { MutationKind, ROOT_CALLER } from "../../vfs/types.js"

export const enc = new TextEncoder()
export const record = enc.encode("line\n")
export const publish = { operation: "publish", exclusive: true, durability: "durable" } as const

/** Run all ready promise jobs on the memory disk, without opening a gate. */
export function drain(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

export function observe<T>(work: Promise<T>) {
  let done = false
  const settle = () => {
    done = true
  }
  void work.then(settle, settle)
  return { work, done: () => done }
}

export class Gate {
  readonly entered = Promise.withResolvers<void>()
  readonly release = Promise.withResolvers<void>()
  async wait(): Promise<void> {
    this.entered.resolve()
    await this.release.promise
  }
}

export class PublicationDisk extends FaultingMemoryDisk {
  private readonly gates: Gate[] = []
  private readonly roots: { gate: Gate; afterFlush: boolean }[] = []
  private batch?: Gate

  holdRoot(afterFlush = false): Gate {
    const gate = new Gate()
    this.gates.push(gate)
    this.roots.push({ gate, afterFlush })
    return gate
  }

  holdBatch(): Gate {
    const gate = new Gate()
    this.gates.push(gate)
    this.batch = gate
    return gate
  }

  resume(): void {
    for (const gate of this.gates) gate.release.resolve()
  }

  override async writeBatch(items: readonly ExtentWriteBatchItem[]) {
    const gate = this.batch
    delete this.batch
    if (gate) await gate.wait()
    await super.writeBatch(items)
  }

  override async publishRoot(...args: Parameters<FaultingMemoryDisk["publishRoot"]>) {
    const held = this.roots.shift()
    if (held && !held.afterFlush) await held.gate.wait()
    await super.publishRoot(...args)
    if (held?.afterFlush) await held.gate.wait()
  }
}

const open = { access: OpenAccess.WRITE, create: true, append: true } as const

export async function mounted() {
  const disk = new PublicationDisk()
  const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true, autoGc: false })
  const engine = new VfsEngine()
  const base = await engine.mount({ at: "/", driver })
  const tmp = await engine.mount({ at: "/tmp", driver: new TmpfsDriver(), createMountPoint: true })
  const inner = await engine.openRoot("/")
  const root = new PublicRootedHandle(Symbol(), engine, inner, driver, new Map())
  const history = await engine.openPath("/history", open)
  const other = await engine.openPath("/tmp/other", open)
  const raw = await engine.openPath("/raw", open)
  const inode = (await raw.stat()).ino
  const historyIno = (await history.stat()).ino
  await driver.sync(0n)

  async function image() {
    const copy = await DiskfsDriver.open(disk.cloneAfterCrash({ readOnly: true }), {
      autoGc: false,
    })
    try {
      const saved = await copy.reconcile(publish.operation, new Uint8Array())
      const bytes = new Uint8Array(record.length + 1)
      const count = await copy.readRange(ROOT_CALLER, historyIno, 0n, bytes)
      return { receipt: Boolean(saved), history: bytes.slice(0, count) }
    } finally {
      await copy.release()
    }
  }

  function append() {
    const frames = [record]
    return history.writeFramed(async () => frames.shift(), {
      stageBuffer: new Uint8Array(record.length),
    })
  }

  function writeRaw() {
    return driver.apply(ROOT_CALLER, {
      kind: MutationKind.WRITE,
      inode,
      offset: 0n,
      bytes: record,
      append: true,
    })
  }

  return {
    disk,
    driver,
    engine,
    root,
    inner,
    history,
    other,
    image,
    append,
    writeRaw,
    link: () => root.replaceSymlink("link", "new", publish),
    lookup: () => driver.lookup(ROOT_CALLER, driver.rootInode, enc.encode("link")),
    async [Symbol.asyncDispose]() {
      disk.resume()
      await Promise.all([raw.close(), history.close(), other.close(), root.close()])
      await engine.unmount(tmp.id)
      await engine.unmount(base.id)
    },
  }
}
