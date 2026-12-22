import { VfsRuntimeClient, type VfsConnection } from "../../vfs/runtime-bridge.js"
import { preview1 } from "./rooted-symlinks-guest.js"

const O_CREAT = 1
const FD_READ = 1n << 1n

const lookups = {
  open: (guest: ReturnType<typeof preview1>, path: string) => guest.contents(path),
  stat: (guest: ReturnType<typeof preview1>, path: string) => guest.stat(path, true),
  create(guest: ReturnType<typeof preview1>, path: string) {
    const fd = guest.open(path, true, O_CREAT, guest.root, FD_READ)
    return fd < 0 ? fd : guest.read(fd)
  },
  probe(guest: ReturnType<typeof preview1>, path: string, fs: VfsRuntimeClient, rooted: boolean) {
    return fs.probe(guest.handleOf(guest.root)!, [path], "file", rooted, rooted) === 0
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
    const guest = preview1(fs, { [preopen]: preopen })
    reply = { value: lookups[lookup](guest, path, fs, preopen === "/") }
    guest.dispose()
  } catch (error) {
    reply = { error: String(error) }
  } finally {
    fs.dispose()
  }
  self.postMessage(reply)
}
