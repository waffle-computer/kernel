import { expect, test } from "bun:test"
import { EINVAL, EIO } from "../core/control/errno.js"
import { decodeTtyEndpointReply, encodeTtyDescriptorReply } from "../proc/tty/endpoint.js"
import { TtyRole } from "../proc/tty/table.js"

const descriptor = { slot: 7, generation: 0x12345678, endpointId: 0xfedcba98 }

test.each([
  { role: TtyRole.MASTER, word: 0 },
  { role: TtyRole.SLAVE, word: 1 },
  { role: TtyRole.SLAVE, viaCtty: true, word: 3 },
])(
  "TTY endpoint reply uses the little-endian wire layout for role word $word",
  ({ word, ...role }) => {
    const info = { ...descriptor, ...role }
    const bytes = encodeTtyDescriptorReply(info)
    expect(Array.from(bytes)).toEqual([
      7,
      0,
      0,
      0,
      0x78,
      0x56,
      0x34,
      0x12,
      0x98,
      0xba,
      0xdc,
      0xfe,
      word,
      0,
      0,
      0,
    ])
    const frame = new Uint8Array(20)
    frame.set(bytes, 2)
    expect(decodeTtyEndpointReply(frame.subarray(2))).toEqual(info)
  },
)

test("a short reply and a spawn-only role are rejected", () => {
  const bytes = new Uint8Array(16)
  expect(() => decodeTtyEndpointReply(bytes.subarray(1))).toThrow(
    expect.objectContaining({ errno: EIO }),
  )
  bytes[12] = 5
  expect(() => decodeTtyEndpointReply(bytes)).toThrow(expect.objectContaining({ errno: EINVAL }))
})
