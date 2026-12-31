/** Where the files of messages are in the kernel's tables, and the bits that a step of `sendmsg` or `recvmsg` says about them. */
import { expect, test } from "bun:test"
import { FILES_PER_MESSAGE } from "../../../kernel/abi/socket-wire.ts"
import { AREA } from "../../../kernel/core/area.ts"
import * as regions from "../../../kernel/tables/regions.ts"
import { END_MESSAGE, NEEDS_MORE, Step } from "../../../kernel/core/shared-numbers.ts"
import { MODULE_BASE, MODULE_WORDS } from "../../../kernel/tables/layout.ts"
import { MAX_SOCKETS, PassedFile, Socket, SOCKET_BASE } from "../../../kernel/tables/rows.ts"

/** As many files as may be on their way before a message is refused, see `LIMIT` in `sockets/passing.rs`. */
const ON_THEIR_WAY = 1024
const CACHE_LINE_WORDS = 16
const MASK_BITS = 32
const isEven = (word: number): boolean => word % 2 === 0

test("the times of every socket stay on eight bytes", () => {
  const times = [Socket.Accessed, Socket.Modified, Socket.Changed]
  const places = [0, 1, MAX_SOCKETS - 1].flatMap((socket) =>
    times.map((time) => SOCKET_BASE + socket * Socket.WORDS + time),
  )
  expect(places.filter((word) => !isEven(word))).toEqual([])
})
test("the last message finds a row for each of its files, and the rows end before the next table", () => {
  const { MAX_PASSED_FILES, PASSED_FILE_BASE, UNUSED_BASE } = regions
  expect(MAX_PASSED_FILES).toBeGreaterThanOrEqual(ON_THEIR_WAY + FILES_PER_MESSAGE)
  expect(PASSED_FILE_BASE % CACHE_LINE_WORDS).toBe(0)
  expect(PASSED_FILE_BASE + MAX_PASSED_FILES * PassedFile.WORDS).toBeLessThanOrEqual(UNUSED_BASE)
  expect(UNUSED_BASE).toBeLessThanOrEqual(MODULE_BASE + MODULE_WORDS)
})
test("no two bits of a step are the same, and the number of files is above all of them", () => {
  const { FILES_SHIFT, ...bits } = Step
  const all = Object.values(bits)
  const together = all.reduce((sum, bit) => sum | bit, 0)
  expect(together).toBe(all.reduce((sum, bit) => sum + bit, 0))
  expect(together).toBeLessThan(1 << FILES_SHIFT)
  expect((FILES_PER_MESSAGE << FILES_SHIFT) >>> FILES_SHIFT).toBe(FILES_PER_MESSAGE)
  expect(END_MESSAGE & NEEDS_MORE).toBe(0)
})
test("a search has a bit for each socket, and shares no byte with what a Worker remembers", () => {
  const { NAMED, NAMES_KEPT, REACHED, PENDING, SOCKET_MASK_WORDS, BYTES } = AREA
  const bytes = SOCKET_MASK_WORDS * Int32Array.BYTES_PER_ELEMENT
  expect(SOCKET_MASK_WORDS * MASK_BITS).toBe(MAX_SOCKETS)
  expect(REACHED).toBeGreaterThanOrEqual(NAMED + NAMES_KEPT * Int32Array.BYTES_PER_ELEMENT)
  expect(PENDING).toBeGreaterThanOrEqual(REACHED + bytes)
  expect(BYTES).toBeGreaterThanOrEqual(PENDING + bytes)
})
