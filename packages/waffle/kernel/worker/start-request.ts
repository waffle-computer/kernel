/** What the page asks for when it starts a program, as the bytes that `start_for` in `apps.rs` takes. */
import type { ExecRequest } from "../abi/calls.ts"
import { byteString } from "../abi/wire.ts"
import { NONE } from "../tables/layout.ts"
import { Start } from "../tables/apps.ts"
import { block, environment, pack, unpack } from "./hand-over.ts"

export interface StartRequest {
  /** From `cwd`, unless it begins with a slash. A script leads to its interpreter. */
  readonly path: string
  readonly argv: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly cwd: string
  readonly uid: number
  readonly gid: number
  /** The page's descriptors that the program gets as 0, 1 and 2, or `NONE` for one that is closed. */
  readonly descriptors: readonly [number, number, number]
  /** The terminal that its session controls. Nobody else may have it. */
  readonly terminal?: number
  /** Where its connections to other computers leave, see `Outside.gateway`. Without a number there are none. */
  readonly gateway?: number
}
/** The same as the Worker finds it that starts the program. */
export interface StartedAs {
  readonly cwd: string
  readonly request: ExecRequest
}

/** No string may have a zero in it. */
export function packStart(request: StartRequest): Uint8Array {
  const { path, argv, env, cwd, uid, gid, descriptors, terminal = NONE, gateway = 0 } = request
  const head = new Int32Array(Start.WORDS)
  head[Start.Uid] = uid
  head[Start.Gid] = gid
  head[Start.Terminal] = terminal
  head[Start.Gateway] = gateway
  head.set(descriptors, Start.Descriptors)
  const strings = pack(block([cwd, path].concat(argv)), block(environment(env)))
  const bytes = new Uint8Array(head.byteLength + strings.length)
  bytes.set(new Uint8Array(head.buffer))
  bytes.set(strings, head.byteLength)
  return bytes
}
/** `data` is what follows the numbers. */
export function unpackStart(data: Uint8Array): StartedAs {
  const [{ bytes, count }, environ] = unpack(data)
  const pathAt = bytes.indexOf(0) + 1
  const argvAt = bytes.indexOf(0, pathAt) + 1
  const executable = byteString(bytes, pathAt, argvAt - pathAt - 1)
  const argv = { bytes: bytes.subarray(argvAt), count: count - 2 }
  return {
    cwd: byteString(bytes, 0, pathAt - 1),
    request: { executable, argv, environ },
  }
}
