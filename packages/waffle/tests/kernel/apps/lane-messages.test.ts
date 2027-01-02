/** What a message leaves in the memory of a program behind a lane that doesn't ask how much has come. */
import { afterEach, expect, test } from "bun:test"
import { Domain, SocketType } from "../../../kernel/tables/sockets.ts"
import { I32 } from "../../../kernel/worker/wasm-code.ts"
import { build } from "../worker/module.ts"
import { closeLanes, HANG_MS, type Played, played } from "./lane-played.ts"

afterEach(closeLanes)

const [WASI, NET] = ["wasi_snapshot_preview1", "runtime_net"]
const PROGRAM = build({
  imports: [{ module: WASI, name: "fd_close", params: [I32], results: [I32] }],
  functions: [{ code: [], export: "_start" }],
})
/** Places in the program's memory. */
const [PAIR, SENT, FILES, BUFFER] = [64, 128, 192, 256]
const [BYTES, MOST_FILES] = [16, 8]
const NO_FILE = -1
/** What is in the message, what earlier calls have left in the window, and what the program has in its buffer. */
const [BYTE, OLD, OWN] = [7, 9, 1]

/** Sends one byte, with a socket of its own or alone. Answers the descriptors and the bytes that the other end finds. */
function received({ guest, window, call }: Played, hasFile: boolean) {
  const { bytes, view } = guest
  expect(call(NET, "socketpair", Domain.UNIX, SocketType.STREAM, 0, PAIR)).toBe(0)
  const [from, to] = [view.getInt32(PAIR, true), view.getInt32(PAIR + 4, true)]
  bytes[SENT] = BYTE
  view.setInt32(FILES, from, true)
  expect(call(NET, "sendmsg", from, SENT, 1, 0, 0, 0, FILES, Number(hasFile), 0)).toBe(0)
  const files = new Int32Array(bytes.buffer, FILES, MOST_FILES).fill(NO_FILE)
  bytes.fill(OWN, BUFFER, BUFFER + BYTES)
  window.fill(OLD)
  expect(call(NET, "recvmsg", to, BUFFER, BYTES, 0, 0, 0, FILES, MOST_FILES, 0, 0, 0)).toBe(0)
  const [file, ...others] = files
  if (hasFile) expect(call(WASI, "fd_close", file!)).toBe(0)
  expect(others).toEqual(Array(MOST_FILES - 1).fill(NO_FILE))
  return { file, came: Array.from(bytes.subarray(BUFFER, BUFFER + BYTES)) }
}
const ONE_BYTE = [BYTE].concat(Array<number>(BYTES - 1).fill(OWN))

test(
  "one descriptor comes, and nothing else changes",
  () =>
    played(PROGRAM, (program) => {
      const { file, came } = received(program, true)
      expect(file).toBeGreaterThan(NO_FILE)
      expect(came).toEqual(ONE_BYTE)
    }),
  HANG_MS,
)
test(
  "no descriptor comes, and the list stays as it was",
  () =>
    played(PROGRAM, (program) => {
      expect(received(program, false)).toEqual({ file: NO_FILE, came: ONE_BYTE })
    }),
  HANG_MS,
)
