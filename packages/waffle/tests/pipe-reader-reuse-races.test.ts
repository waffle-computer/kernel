import { RING_EPOCH_AT } from "../proc/pipe/ring.js"
import { afterEach, expect, test } from "bun:test"
import { isolatedPipes } from "./fixtures/pipes-intrinsics.ts"
import type { PipeEndpointHandle } from "../proc/pipes.js"

const { pipes, atomics: A } = isolatedPipes()
const { PipeController, PipeErrno } = pipes
const controllers: InstanceType<typeof PipeController>[] = []
function words(handle: PipeEndpointHandle) {
  const offset = pipes.pipeRingOffset(handle)
  return {
    owner: new Int32Array(handle.buffer, offset, 1),
    refs: new Int32Array(handle.buffer, offset + 4, 1),
    epoch: new BigInt64Array(handle.buffer, offset + RING_EPOCH_AT, 1),
  }
}
function sameWord(a: ArrayBufferView, b: ArrayBufferView) {
  return a.buffer === b.buffer && a.byteOffset === b.byteOffset
}
function singleReader() {
  const pipe = new PipeController({ capacity: 8, maxReaders: 1 })
  controllers.push(pipe)
  const first = pipe.retain(1, "read"),
    writer = pipe.retain(3, "write")
  first.close()
  const reader = pipe.retain(2, "read")
  return { pipe, reader, writer }
}
afterEach(() => {
  for (const pipe of controllers.splice(0)) pipe.dispose()
})

for (const rollback of [false, true]) {
  test(`writer hangup waits for a reclaiming reader to ${rollback ? "roll back" : "publish"}`, async () => {
    const { pipe, reader, writer } = singleReader()
    const { owner, epoch } = words(reader.handle())
    reader.close()
    const cas = A.compareExchange
    let hangup: Promise<void> | undefined
    let observed = 0
    let settled = false
    A.compareExchange = ((view: Int32Array, index: number, old: number, next: number) => {
      if (rollback && sameWord(view, epoch) && hangup) return BigInt(old) + 1n
      const previous = cas(view, index, old, next)
      if (sameWord(view, owner) && next === -0x80000000 && previous === old) {
        expect(writer.tryWrite([new Uint8Array([7])])).toBe(-PipeErrno.AGAIN)
        expect(writer.readiness().hangup).toBe(false)
        observed = Atomics.load(writer.notification, 0)
        hangup = writer.waitReaderHangup().then(() => {
          settled = true
        })
      }
      return previous
    }) as typeof A.compareExchange
    let inherited
    try {
      if (rollback) expect(() => pipe.retain(4, "read")).toThrow("limit reached")
      else inherited = pipe.retain(4, "read")
    } finally {
      A.compareExchange = cas
    }
    expect(hangup).toBeDefined()
    expect(Atomics.load(writer.notification, 0)).not.toBe(observed)
    await Promise.resolve()
    expect(settled).toBe(false)
    if (inherited) {
      expect(writer.tryWrite([new Uint8Array([7])])).toBe(1)
      await Bun.sleep(0)
      expect(settled).toBe(false)
      inherited.close()
    }
    await hangup
    expect(writer.tryWrite([new Uint8Array([7])])).toBe(-PipeErrno.PIPE)
  })
}
