import {
  answer,
  awaitWord,
  bytes,
  DONE,
  GO,
  iovec,
  keep,
  loaded,
  MAIN_COUNT,
  MAIN_IOV,
  PATHS,
  PIPE,
  READ_BUFFER,
  ROOT_FD,
  spawnThread,
  THREAD_COUNT,
  THREAD_IOV,
  threaded,
} from "./sibling-guests.js"

// A program whose thread makes a pipe, writes to it and returns at once. Main then reads it.

export const PIPE_TEXT = "ready"
/** The first descriptors after the root preopen, which the pipe's ends take. */
const READ_END = ROOT_FD + 1
const WRITE_END = ROOT_FD + 2

export const makePipe = [
  `(drop (call $pipe (i32.const ${PIPE})))`,
  iovec(THREAD_IOV, PATHS, PIPE_TEXT.length),
  keep(
    0,
    `(call $fd_write ${loaded(PIPE + 4)} (i32.const ${THREAD_IOV}) (i32.const 1) (i32.const ${THREAD_COUNT}))`,
  ),
].join("\n")
/** Read the text, close the write end, then read the end of the pipe. */
const readPipe = [
  iovec(MAIN_IOV, READ_BUFFER, 2 * PIPE_TEXT.length),
  keep(
    1,
    `(call $fd_read (i32.const ${READ_END}) (i32.const ${MAIN_IOV}) (i32.const 1) (i32.const ${MAIN_COUNT}))`,
  ),
  keep(2, `(call $fd_close (i32.const ${WRITE_END}))`),
  keep(
    3,
    `(call $fd_read (i32.const ${READ_END}) (i32.const ${MAIN_IOV}) (i32.const 1) (i32.const ${THREAD_COUNT}))`,
  ),
].join("\n")

/** Where the program keeps the errno of each of its four calls on the pipe. */
export const PIPE_ANSWERS: readonly number[] = [0, 1, 2, 3].map(answer)

/** Main starts the thread on `GO`, and reads the pipe once the thread is done. */
export function lastPipeGuest(): Promise<Uint8Array<ArrayBuffer>> {
  const text = bytes(PATHS, PIPE_TEXT)
  const main = [text, awaitWord(GO), spawnThread(), awaitWord(DONE), readPipe]
  return threaded(main.join("\n"), makePipe)
}
