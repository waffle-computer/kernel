/** One staged piece and the bytes a program can read back through the same lane. */
import { expect } from "bun:test"
import { WINDOW_BYTES, WINDOW_START } from "../../../../kernel/lane/layout.ts"
import { type Behind, BUFFER, type Lanes, OUT, WASI } from "../behind-lanes.ts"
import { PART } from "./shared.ts"

export function stagedWrite(
  program: Behind,
  fd: number,
  bytes: Uint8Array,
  offset?: number,
): number | Promise<number> {
  const room = WINDOW_BYTES - WINDOW_START
  expect(bytes.length).toBeGreaterThan(room)
  for (let at = 0; at < bytes.length; at += room) {
    const chunk = bytes.subarray(at, at + room)
    program.bytes.set(chunk, WINDOW_START)
    expect(program.guest.send(at, chunk.length, bytes.length, WINDOW_START, true)).toBe(true)
  }
  // The contents must survive reuse of the window.
  program.bytes.fill(0xee)
  const list = program.list([WINDOW_BYTES, bytes.length])
  if (offset === undefined) return program.call(WASI, "fd_write", fd, ...list, OUT)
  return program.call(WASI, "fd_pwrite", fd, ...list, BigInt(offset), OUT)
}

export async function expectContents(
  lanes: Lanes,
  reader: Behind,
  fd: number,
  expected: Uint8Array,
): Promise<void> {
  for (let at = 0; ; at += reader.out) {
    const list = reader.list([BUFFER, PART])
    expect(await lanes.through(reader.call(WASI, "fd_pread", fd, ...list, BigInt(at), OUT))).toBe(0)
    if (reader.out === 0) {
      expect(at).toBe(expected.length)
      return
    }
    const bytes = reader.bytes.subarray(BUFFER, BUFFER + reader.out)
    expect(Buffer.compare(bytes, expected.subarray(at, at + reader.out))).toBe(0)
  }
}

/** Drain runnable calls and check that this one is still waiting. */
export async function waiting(lanes: Lanes, answer: number | Promise<number>): Promise<boolean> {
  let isOver = false
  const over = (): void => void (isOver = true)
  void Promise.resolve(answer).then(over, over)
  await lanes.settle()
  return !isOver
}
