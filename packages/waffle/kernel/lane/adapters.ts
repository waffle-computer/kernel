/** What a program brings along to run JavaScript beside its Wasm module. */
import type { GuestMemory } from "../abi/wire.ts"
import type { LaneCalls } from "./caller.ts"

export interface Adapter {
  /** They come before the lane's own. */
  readonly imports: Readonly<Record<string, Readonly<Record<string, WebAssembly.ImportValue>>>>
  /** Runs the program's handlers for one signal that waits, in place of a dispatcher in its module. */
  readonly dispatch?: () => number
  /** Before `_start`. */
  start?(exports: WebAssembly.Exports): void
  /** After `_start` has returned. Answers the exit status, when the program is really over. */
  after?(instance: WebAssembly.Instance): Promise<number>
}
export type MakeAdapter = (guest: GuestMemory, lane: LaneCalls) => Adapter
/** What the C part of `jsguest` offers to scripts. Paths are texts with a NUL. */
interface Offered {
  readonly memory: WebAssembly.Memory
  js_room(bytes: number): number
  js_open(path: number, flags: number): number
  js_read(fd: number, to: number, bytes: number): number
  js_write(fd: number, from: number, bytes: number): number
  js_close(fd: number): number
  js_ready(fd: number): number
  js_spawn(path: number, out: number): number
  js_kill(pid: number, signal: number): number
  js_timer(ms: number): number
  js_wait(pid: number): number
  js_now(): number
}
const O_RDONLY = 0x04000000

/** A small one for tests: a script gets `os`, whose functions are the C library of its program. */
function scriptAdapter(guest: GuestMemory, lane: LaneCalls): Adapter {
  let c: Offered
  let script: unknown
  // The realm is closed before the script runs.
  const closeWorker = close.bind(globalThis)
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  const put = (bytes: Uint8Array): number => {
    const at = c.js_room(bytes.length + 1)
    guest.bytes.set(bytes, at)
    guest.bytes[at + bytes.length] = 0
    return at
  }
  const copyOf = (at: number, length: number): DataView<ArrayBuffer> => {
    const copy = guest.take(at, length)
    if (!copy) throw new RangeError("this is not all inside the program's memory")
    return copy
  }
  const text = (from: number, length: number): string => decoder.decode(copyOf(from, length))
  const os = {
    /** As the browser can do it for want of memory. */
    closeWorker,
    read(path: string): string {
      const fd = c.js_open(put(encoder.encode(path)), O_RDONLY)
      if (fd < 0) throw new Error(`cannot open ${path}`)
      const bytes = 65536
      const at = c.js_room(bytes)
      let all = ""
      for (let n = c.js_read(fd, at, bytes); n > 0; n = c.js_read(fd, at, bytes)) all += text(at, n)
      c.js_close(fd)
      return all
    },
    write(line: string): number {
      const bytes = encoder.encode(line)
      return c.js_write(1, put(bytes), bytes.length)
    },
    kill: (pid: number, signal: number): number => c.js_kill(pid, signal),
    /** Milliseconds, as the program knows them. */
    now: (): number => c.js_now(),
    /** Starts a shell command whose output comes from `fd`. */
    start(command: string): { pid: number; fd: number } {
      const out = c.js_room(4)
      const line = put(encoder.encode(command))
      const pid = c.js_spawn(line, out)
      if (pid < 0) throw new Error(`cannot run ${command}`)
      return { pid, fd: copyOf(out, 4).getInt32(0, true) }
    },
    isReady: (fd: number): boolean => c.js_ready(fd) > 0,
    /** A descriptor that is ready after so long. */
    timer: (ms: number): number => c.js_timer(ms),
    heard: (): number => Atomics.load(lane.news, 0),
    /** Until there is news after `heard`, while timers and other promises go on. */
    news: async (heard: number): Promise<unknown> =>
      (
        Atomics as unknown as {
          waitAsync(at: Int32Array, i: number, value: number): { value: unknown }
        }
      ).waitAsync(lane.news, 0, heard).value,
    /** Runs a shell command, and answers its status and what it printed. */
    run(command: string): { status: number; out: string } {
      const { pid, fd } = os.start(command)
      return os.finish(pid, fd)
    },
    finish(pid: number, fd: number): { status: number; out: string } {
      const at = c.js_room(4096)
      let all = ""
      for (let n = c.js_read(fd, at, 4096); n > 0; n = c.js_read(fd, at, 4096)) all += text(at, n)
      c.js_close(fd)
      return { status: c.js_wait(pid), out: all }
    },
  }
  return {
    imports: {
      js: {
        run: (from: number, length: number): number => {
          script = new Function("os", text(from >>> 0, length >>> 0))(os)
          return 0
        },
      },
    },
    start: (exports) => void (c = exports as unknown as Offered),
    after: async () => {
      await script
      return 0
    },
  }
}
/** Of anything that JavaScript of others has thrown. An object without a prototype has no text, and would throw again. */
export function textOf(error: unknown): string {
  try {
    return String(error)
  } catch {
    return "something without a text was thrown"
  }
}

const ADAPTERS: Readonly<Record<string, MakeAdapter>> = { jsguest: scriptAdapter }

/** The adapter of a program, if it has one: the default export of the module at `url`, which only that program's Worker loads. */
export async function adapterOf(
  name: string,
  url: string | undefined,
): Promise<MakeAdapter | undefined> {
  if (url === undefined) return ADAPTERS[name]
  const { default: make } = (await import(url)) as { readonly default: MakeAdapter }
  return make
}
