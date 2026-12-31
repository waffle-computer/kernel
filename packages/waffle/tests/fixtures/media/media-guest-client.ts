import { createMediaGuest } from "../../../browser/media/guest.js"
import {
  MEDIA_ARENA_LAYOUT,
  type MediaArenaHandle,
  type MediaCommandOpcode,
  type MediaConnection,
} from "../../../browser/media/protocol.js"
import {
  decodeMediaReplies,
  encodeMediaCommand,
  type DecodedMediaReply,
} from "../../../browser/media/wire.js"

/** A program's side of one media connection, in a Worker that may block. */
export class WorkerGuestClient {
  readonly memory = new WebAssembly.Memory({ initial: 16 })
  readonly imports: Record<string, (...args: never[]) => number>
  readonly connId: number
  readonly #guest: ReturnType<typeof createMediaGuest>
  #reqId = 1

  constructor(connection: MediaConnection) {
    this.#guest = createMediaGuest(
      connection,
      () => this.memory,
      () => {},
    )
    this.imports = this.#guest.imports.runtime_media as Record<string, (...args: never[]) => number>
    const openStatus = this.imports.open!(0 as never, 64 as never)
    if (openStatus !== 0) throw new Error(`runtime_media.open failed: ${openStatus}`)
    this.connId = new DataView(this.memory.buffer, 64, 4).getUint32(0, true)
  }

  send(opcode: MediaCommandOpcode, meta: Record<string, unknown>, binary?: Uint8Array): number {
    const requestId = this.#reqId++
    const bytes = encodeMediaCommand(opcode, requestId, meta, binary)
    const ptr = 4096
    new Uint8Array(this.memory.buffer, ptr, bytes.byteLength).set(bytes)
    const st = this.imports.append!(this.connId as never, ptr as never, bytes.byteLength as never)
    if (st !== 0) throw new Error(`runtime_media.append failed: ${st}`)
    return requestId
  }

  waitReplies(timeoutMs = 5000): DecodedMediaReply[] {
    const bufPtr = 65536
    const bufLen = 65536
    const writtenPtr = 128
    const timeoutNs = BigInt(timeoutMs) * 1_000_000n
    const st = this.imports.completions!(
      this.connId as never,
      bufPtr as never,
      bufLen as never,
      timeoutNs as never,
      writtenPtr as never,
    )
    if (st !== 0) throw new Error(`runtime_media.completions failed: ${st}`)
    const written = new DataView(this.memory.buffer, writtenPtr, 4).getUint32(0, true)
    if (written === 0) return []
    return decodeMediaReplies(new Uint8Array(this.memory.buffer, bufPtr, written), written)
  }

  awaitMatching(
    predicate: (reply: DecodedMediaReply) => boolean,
    stash: DecodedMediaReply[],
    label: string,
  ): DecodedMediaReply {
    const deadline = Date.now() + 8000
    for (;;) {
      const idx = stash.findIndex(predicate)
      if (idx >= 0) return stash.splice(idx, 1)[0]!
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`)
      const incoming = this.waitReplies(200)
      for (const item of incoming) stash.push(item)
    }
  }

  arenaWrite(data: Uint8Array): MediaArenaHandle {
    const slotPtr = 256
    const srcPtr = 131072
    new Uint8Array(this.memory.buffer, srcPtr, data.byteLength).set(data)
    const st = this.imports.arena_write!(
      this.connId as never,
      slotPtr as never,
      srcPtr as never,
      data.byteLength as never,
    )
    if (st !== 0) throw new Error(`runtime_media.arena_write failed: ${st}`)
    const view = new DataView(this.memory.buffer, slotPtr, MEDIA_ARENA_LAYOUT.handleBytes)
    return {
      slotId: view.getUint32(0, true),
      generation: view.getUint32(4, true),
      offset: view.getUint32(8, true),
      length: view.getUint32(12, true),
    }
  }

  arenaRead(handle: MediaArenaHandle): Uint8Array {
    const handlePtr = 512
    const dstPtr = 262144
    const view = new DataView(this.memory.buffer, handlePtr, MEDIA_ARENA_LAYOUT.handleBytes)
    view.setUint32(0, handle.slotId, true)
    view.setUint32(4, handle.generation, true)
    view.setUint32(8, handle.offset, true)
    view.setUint32(12, handle.length, true)
    const st = this.imports.arena_read!(
      this.connId as never,
      handlePtr as never,
      dstPtr as never,
      handle.length as never,
    )
    if (st !== 0) throw new Error(`runtime_media.arena_read failed: ${st}`)
    const out = new Uint8Array(handle.length)
    out.set(new Uint8Array(this.memory.buffer, dstPtr, handle.length))
    return out
  }

  close(): void {
    this.imports.close!(this.connId as never)
    this.#guest.dispose()
  }
}
