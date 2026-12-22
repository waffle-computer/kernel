import { RIGHTS_PATH_ONLY } from "../../core/rights.js"
import { LOOKUP_SYMLINK_FOLLOW, O_CREAT, O_PATH } from "../../core/wasi/constants.js"
import { installLibcProfile } from "../../core/wasi/libc-profile.js"
import { STATFS_RECORD_BYTES } from "../../core/wasi/system-records.js"
import { VfsRuntimeClient, type VfsConnection } from "../../vfs/runtime-bridge.js"
import { guestFunction, guestModule } from "./publication-wasm.js"
import { preview1 } from "./rooted-symlinks-guest.js"

const FD_READ = 1n << 1n
const ACCESS_R_OK = 4
const PATH_AT = 256
const OUT_AT = 4096

const libcCalls = guestModule("runtime_fs", [
  { name: "path_access", parameters: ["i32", "i32", "i32", "i32", "i32"] },
  { name: "path_statfs", parameters: ["i32", "i32", "i32", "i32", "i32", "i32"] },
  {
    name: "path_open_mode",
    parameters: ["i32", "i32", "i32", "i32", "i32", "i64", "i64", "i32", "i32", "i32"],
  },
])

type Guest = ReturnType<typeof preview1>

/** One of the calls wasi-libc adds to Preview 1, with `path` written for it. */
function libc(
  guest: Guest,
  name: string,
  path: string,
  args: (length: number) => (number | bigint)[],
) {
  const encoded = new TextEncoder().encode(path)
  guest.wasi.state.memory.bytes().set(encoded, PATH_AT)
  const instance = new WebAssembly.Instance(libcCalls, guest.wasi.imports(libcCalls))
  return guestFunction(instance, name)(...args(encoded.length))
}

const lookups = {
  open: (guest: Guest, path: string) => guest.contents(path),
  stat: (guest: Guest, path: string) => guest.stat(path, true),
  create(guest: Guest, path: string) {
    const fd = guest.open(path, true, O_CREAT, guest.root, FD_READ)
    return fd < 0 ? fd : guest.read(fd)
  },
  probe(guest: Guest, path: string, fs: VfsRuntimeClient, rooted: boolean) {
    return fs.probe(guest.handleOf(guest.root)!, [path], "file", rooted, rooted) === 0
  },
  /** `faccessat`: 0 or the errno. */
  access: (guest: Guest, path: string) =>
    libc(guest, "path_access", path, (length) => [
      guest.root,
      PATH_AT,
      length,
      ACCESS_R_OK,
      LOOKUP_SYMLINK_FOLLOW,
    ]),
  /** `statfs`: 0 or the errno. */
  statfs: (guest: Guest, path: string) =>
    libc(guest, "path_statfs", path, (length) => [
      guest.root,
      LOOKUP_SYMLINK_FOLLOW,
      PATH_AT,
      length,
      OUT_AT,
      STATFS_RECORD_BYTES,
    ]),
  /** `open` with `O_PATH`: the filetype of what the descriptor names, or a negative errno. */
  pathOnly(guest: Guest, path: string) {
    const error = libc(guest, "path_open_mode", path, (length) => [
      guest.root,
      LOOKUP_SYMLINK_FOLLOW,
      PATH_AT,
      length,
      O_PATH,
      RIGHTS_PATH_ONLY,
      0n,
      0,
      0,
      OUT_AT,
    ])
    if (error) return -error
    return guest.filetype(guest.wasi.state.memory.view().getUint32(OUT_AT, true))
  },
}

export type LazyLookup = keyof typeof lookups

export interface LazyLookupRequest {
  readonly connection: VfsConnection
  /** The guest's only preopen. */
  readonly preopen: string
  readonly path: string
  readonly lookup: LazyLookup
}

/** One guest whose synchronous WASI calls wait on the loader in the parent thread. */
self.onmessage = ({ data }: MessageEvent<LazyLookupRequest>) => {
  const { connection, preopen, path, lookup } = data
  const fs = new VfsRuntimeClient(connection)
  let reply: { readonly value?: string | number | boolean; readonly error?: string }
  try {
    const guest = preview1(fs, { [preopen]: preopen }, (wasi) => installLibcProfile(wasi))
    reply = { value: lookups[lookup](guest, path, fs, preopen === "/") }
    guest.dispose()
  } catch (error) {
    reply = { error: String(error) }
  } finally {
    fs.dispose()
  }
  self.postMessage(reply)
}
