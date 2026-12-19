import {
  atomicLoad,
  call,
  count,
  DROP,
  guestModule,
  i32,
  I32_EQ,
  load,
  spawn,
  spawnImport,
  store,
  wait32Result,
  when,
  whileTrue,
  type GuestFunctionImport,
} from "../threads-guest-module.js"
import { DONE, MemoryRequest } from "./memory-limit-protocol.js"

const I32 = 0x7f
const WORD = Int32Array.BYTES_PER_ELEMENT
const imports: GuestFunctionImport[] = [
  spawnImport,
  { module: "runtime_proc", name: "exec", params: [I32, I32] },
  { name: "fd_read", params: [I32, I32, I32, I32] },
  { name: "fd_write", params: [I32, I32, I32, I32] },
  { name: "proc_exit", params: [I32], result: false },
]
const EXEC = 1
const READ = 2
const WRITE = 3
const EXIT = 4

/** The other thread adds to this until the process ends. */
const COUNTER = 64
const SEEN = 68
const NAP = 72
const ANSWER = 76
const BYTE = 80
const IOVEC = 88
const MOVED = 96
const REQUEST = 512
const NAP_NS = 1_000_000n

const nap = wait32Result(NAP, NAP_NS).concat(DROP)
const isRequest = (request: MemoryRequest) =>
  load(BYTE).concat(i32(request.charCodeAt(0)), [I32_EQ])
const transfer = (operation: number, fd: number, address: number, length: number) =>
  store(IOVEC, i32(address)).concat(
    store(IOVEC + WORD, i32(length)),
    i32(fd),
    i32(IOVEC),
    i32(1),
    i32(MOVED),
    call(operation),
    DROP,
  )

/** Answers once the other thread has counted on, so it still runs. */
const seeCounting = store(SEEN, atomicLoad(COUNTER)).concat(
  whileTrue(atomicLoad(COUNTER).concat(load(SEEN), [I32_EQ]), nap),
  store(ANSWER, i32(DONE)),
)

function serve(request: Uint8Array) {
  const padded = new Uint8Array(Math.ceil(request.length / WORD) * WORD)
  padded.set(request)
  const view = new DataView(padded.buffer)
  const words = Array.from({ length: padded.length / WORD }, (_, index) =>
    store(REQUEST + index * WORD, i32(view.getInt32(index * WORD, true))),
  )
  const exec = i32(REQUEST).concat(i32(request.length), call(EXEC))
  const nextByte = store(BYTE, i32(0)).concat(transfer(READ, 0, BYTE, 1), load(MOVED))
  const answer = when(isRequest(MemoryRequest.EXEC), store(ANSWER, exec)).concat(
    when(isRequest(MemoryRequest.ANSWER), seeCounting),
    transfer(WRITE, 1, ANSWER, WORD),
  )
  return words.flat().concat(whileTrue(nextByte, answer), i32(0), call(EXIT))
}

/** Two threads: one takes the requests, the second one if `second`. The other counts. */
export function threadedCaller(request: Uint8Array, second: boolean) {
  const serving = serve(request)
  const counting = whileTrue(i32(1), count(COUNTER).concat(nap))
  return guestModule({
    imports,
    initial: spawn(0).concat(DROP, second ? counting : serving),
    secondary: second ? serving : counting,
  })
}
