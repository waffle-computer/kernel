import { dlopen, FFIType, ptr } from "bun:ffi"
import { openSync, writeSync } from "node:fs"

/**
 * Linux holds the pipe mutex while splice waits for room in a socket. Another thread
 * opening the FIFO sleeps in the kernel until this process releases the mutex, even
 * after SIGKILL. The socket has no reader, so only stopping this process releases it.
 */
function holdPipe(path: string): void {
  const { i32, i64_fast, ptr: pointer, u64 } = FFIType
  const { symbols } = dlopen("libc.so.6", {
    socketpair: { args: [i32, i32, i32, pointer], returns: i32 },
    send: { args: [i32, pointer, u64, i32], returns: i64_fast },
    splice: { args: [i32, pointer, i32, pointer, u64, i32], returns: i64_fast },
  })
  const AF_UNIX = 1
  const SOCK_STREAM = 1
  const MSG_DONTWAIT = 0x40
  const pair = new Int32Array(2)
  if (symbols.socketpair(AF_UNIX, SOCK_STREAM, 0, ptr(pair)) !== 0) throw new Error("socketpair")
  const socket = pair[0]!
  const bytes = new Uint8Array(4096)
  while (symbols.send(socket, ptr(bytes), bytes.length, MSG_DONTWAIT) > 0) continue
  const pipe = openSync(path, "r+")
  writeSync(pipe, "x")
  symbols.splice(pipe, null, socket, null, 1, 0)
  throw new Error("splice did not block")
}
if (import.meta.main) holdPipe(process.argv[2]!)

export function holdOpen(path: string) {
  if (!Bun.spawnSync(["mkfifo", path]).success) throw new Error("mkfifo")
  const holder = Bun.spawn([process.execPath, import.meta.path, path], { stderr: "inherit" })
  return async () => {
    holder.kill("SIGKILL")
    await holder.exited
  }
}
