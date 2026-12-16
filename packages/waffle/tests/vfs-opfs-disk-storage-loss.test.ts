import { afterEach, describe, expect, test } from "bun:test"
import { OpfsExtentDisk } from "../vfs/diskfs/opfs-disk.js"
import { OpfsIoErrorCode } from "../vfs/diskfs/opfs-io-errors.js"
import type { OpfsIoRequest, OpfsIoResponse } from "../vfs/diskfs/opfs-io-worker.js"
import { OpfsIoKind } from "../vfs/diskfs/opfs-layout.js"
import {
  DEFAULT_HANDOFF_TIMEOUT_MS,
  MIN_RUNTIME_OPFS_HANDLES,
} from "../vfs/diskfs/opfs-messages.js"
import { BLOCK_SIZE } from "../vfs/types.js"

/**
 * The I/O Worker's end of a disk's port, answered by hand: each request waits until the test
 * replies to it, so a request can still be pending when the disk ends.
 */
class ScriptedIoWorker {
  readonly channel = new MessageChannel()
  private readonly queued: OpfsIoRequest[] = []
  private readonly waiting: ((request: OpfsIoRequest) => void)[] = []

  constructor() {
    this.channel.port2.onmessage = (event: MessageEvent<OpfsIoRequest | { type: string }>) => {
      // Signals such as a handoff abort carry a `type` and want no answer.
      if (!("kind" in event.data)) return
      const next = this.waiting.shift()
      if (next) next(event.data)
      else this.queued.push(event.data)
    }
  }

  request(): Promise<OpfsIoRequest> {
    const queued = this.queued.shift()
    if (queued) return Promise.resolve(queued)
    return new Promise((resolve) => this.waiting.push(resolve))
  }

  reply(response: OpfsIoResponse): void {
    this.channel.port2.postMessage(response)
  }

  close(): void {
    this.channel.port2.close()
  }
}

const workers: ScriptedIoWorker[] = []
afterEach(() => {
  for (const worker of workers.splice(0)) worker.close()
})

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
    return undefined
  } catch (error) {
    return error
  }
}

/** An open disk with one read still unanswered when a second read meets lost storage. */
async function lostWithPendingRead() {
  const worker = new ScriptedIoWorker()
  workers.push(worker)
  const opening = OpfsExtentDisk.open({
    port: worker.channel.port1,
    dirName: "pending-loss",
    incarnation: 1,
    create: true,
    maxHandles: MIN_RUNTIME_OPFS_HANDLES,
    handoffMs: DEFAULT_HANDOFF_TIMEOUT_MS,
  })
  const open = await worker.request()
  worker.reply({ id: open.id, ok: true })
  const disk = await opening

  const pending = rejection(disk.read({ extent: 0, block: 0 }, new Uint8Array(BLOCK_SIZE)))
  await worker.request()
  const losing = rejection(disk.read({ extent: 0, block: 1 }, new Uint8Array(BLOCK_SIZE)))
  const lost = await worker.request()
  worker.reply({
    id: lost.id,
    ok: false,
    code: OpfsIoErrorCode.STORAGE_LOST,
    message: "Storage lost",
  })
  const loss = await losing
  expect(loss).toBe(disk.storageLoss)
  return { worker, disk, pending, loss }
}

describe("OPFS disk ending after lost storage", () => {
  test("retiring rejects a request still pending with the loss", async () => {
    const { disk, pending, loss } = await lostWithPendingRead()
    disk.markRetired()
    expect(await pending).toBe(loss)
  })

  test("closing rejects a request still pending with the loss", async () => {
    const { worker, disk, pending, loss } = await lostWithPendingRead()
    const closing = disk.close()
    const close = await worker.request()
    expect(close.kind).toBe(OpfsIoKind.CLOSE)
    worker.reply({ id: close.id, ok: true })
    await closing
    expect(await pending).toBe(loss)
  })

  test("losing the I/O Worker rejects a request still pending with the loss", async () => {
    const { disk, pending, loss } = await lostWithPendingRead()
    disk.fail(new Error("I/O Worker gone"))
    expect(await pending).toBe(loss)
  })
})
