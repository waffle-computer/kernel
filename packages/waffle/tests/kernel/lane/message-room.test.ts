import { expect, test } from "bun:test"
import { WINDOW_BYTES } from "../../../kernel/lane/layout.ts"
import { bytesOf, copiesOf, copyIn } from "../../../kernel/lane/room.ts"
import { SHAPES } from "../../../kernel/lane/shapes.ts"

const SEND = "runtime_net.sendmsg"
const [DATA, ADDRESS, FILES, RESULT] = [32, 64, 128, 2048]
const OLD = 0x5a
const WORD = Uint32Array.BYTES_PER_ELEMENT
/** So many go with one message on Linux, `SCM_MAX_FD`. */
const FILES_PER_MESSAGE = 253

test("a send copies only the descriptor list into the shared room again on each attempt", () => {
  const copies = copiesOf(SEND, SHAPES.get(SEND)!)
  const room = bytesOf(new ArrayBuffer(WINDOW_BYTES), 0)
  const lane = bytesOf(new ArrayBuffer(WINDOW_BYTES), 0)
  const descriptors = new DataView(lane.bytes.buffer)
  for (const [at, count] of [
    [FILES, 2],
    [FILES + 1, 2],
    [FILES, FILES_PER_MESSAGE],
    [FILES, 0],
  ] as const) {
    for (let i = 0; i < count; i++) descriptors.setUint32(at + i * WORD, i + 3, true)
    const args = [1, DATA, 8, 0, ADDRESS, 8, at, count, RESULT]
    for (const stale of [OLD, OLD + 1]) {
      room.bytes.fill(stale)
      copyIn(copies, lane, room, args)
      const end = at + count * WORD
      expect(room.bytes.slice(at, end)).toEqual(lane.bytes.slice(at, end))
      expect(room.bytes.subarray(DATA, at).every((byte) => byte === stale)).toBe(true)
      expect(room.bytes[end]).toBe(stale)
    }
  }
})
