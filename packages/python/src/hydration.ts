import type { Preparation } from "./preparation.ts"

type Listing = ReadonlyMap<string, { readonly kind: string }>
type Entry = { readonly kind: string; readonly children?: Listing }
export interface PythonPayloadFilesystem {
  lookup(path: string): Promise<Entry | undefined>
  readFile(
    path: string,
    options: { readonly maxBytes?: number; readonly signal?: AbortSignal },
  ): Promise<Uint8Array | undefined>
  mkdirp(path: string): Promise<void>
  writeFile(
    path: string,
    bytes: string | Uint8Array,
    mode: { readonly exclusive: true },
  ): Promise<void>
  remove(path: string, options: { readonly ifContent: Uint8Array }): Promise<unknown>
  drain(): Promise<void>
}

export interface PythonPayloadRuntime {
  readonly disposed: boolean
  readonly filesystem: PythonPayloadFilesystem
}

const concurrency = 8
const kind = { file: "file", directory: "dir" } as const
const empty: Listing = new Map()
const parent = (path: string) => path.slice(0, path.lastIndexOf("/"))
const name = (path: string) => path.slice(path.lastIndexOf("/") + 1)
const collision = (path: string) => new Error(`Python payload collision: ${path}`)

function ancestors(files: Iterable<string>) {
  const directories = new Set<string>()
  for (const file of files) {
    let path = parent(file)
    while (path && !directories.has(path)) {
      directories.add(path)
      path = parent(path)
    }
  }
  const levels: string[][] = []
  for (const path of directories) {
    const depth = path.split("/").length - 2
    ;(levels[depth] ??= []).push(path)
  }
  return levels
}

async function parallel<T>(
  entries: Iterable<T>,
  operation: (entry: T) => Promise<void>,
  attempt?: Preparation,
) {
  const iterator = entries[Symbol.iterator]()
  async function work() {
    while (!attempt?.controller.signal.aborted) {
      const next = iterator.next()
      if (next.done) return
      await operation(next.value)
    }
  }
  const workers = Array.from({ length: concurrency }, () => (attempt ? attempt.run(work) : work()))
  const results = await Promise.allSettled(workers)
  attempt?.controller.signal.throwIfAborted()
  for (const result of results) if (result.status === "rejected") throw result.reason
}

export function ensureLive(runtime: PythonPayloadRuntime, attempt: Preparation) {
  attempt.controller.signal.throwIfAborted()
  if (runtime.disposed) throw new Error("Python installation is disposed")
}

async function borrow(
  fs: PythonPayloadFilesystem,
  path: string,
  bytes: Uint8Array,
  signal: AbortSignal,
) {
  const current = await fs
    .readFile(path, { maxBytes: bytes.length, signal })
    .catch((error: unknown) => {
      if (error instanceof Error && error.name === "FileSizeLimitError") throw collision(path)
      throw error
    })
  if (current?.length !== bytes.length || !bytes.every((byte, i) => byte === current[i]))
    throw collision(path)
}

type Files = Map<string, Uint8Array<ArrayBuffer>>

export class PythonTree {
  private readonly runtime: PythonPayloadRuntime
  private readonly owned: Files = new Map()
  private pendingDrain = false

  constructor(runtime: PythonPayloadRuntime) {
    this.runtime = runtime
  }

  async hydrate(files: Files, attempt: Preparation) {
    const listings = new Map<string, Listing | undefined>()
    const paths = Array.from(files.keys(), (path) => "/" + path)
    for (const level of ancestors(paths))
      await parallel(level, (path) => this.directory(path, listings, attempt), attempt)
    await parallel(
      paths,
      async (path) => {
        const key = path.slice(1)
        const bytes = files.get(key)!
        files.delete(key)
        await this.populate(path, bytes, listings.get(parent(path)), attempt)
      },
      attempt,
    )
    ensureLive(this.runtime, attempt)
    this.pendingDrain = true
    await this.runtime.filesystem.drain()
    this.pendingDrain = false
  }

  private async directory(
    path: string,
    listings: Map<string, Listing | undefined>,
    attempt: Preparation,
  ) {
    const fs = this.runtime.filesystem
    const listing = listings.get(parent(path))
    ensureLive(this.runtime, attempt)
    const known = listing?.get(name(path))
    if (known && known.kind !== kind.directory) throw collision(path)
    const entry = listing && !known ? undefined : await fs.lookup(path)
    if (entry && entry.kind !== kind.directory) throw collision(path)
    if (entry) {
      listings.set(path, entry.children)
      return
    }
    ensureLive(this.runtime, attempt)
    await fs.mkdirp(path)
    this.pendingDrain = true
    listings.set(path, empty)
  }

  private async populate(
    path: string,
    bytes: Uint8Array<ArrayBuffer>,
    listing: Listing | undefined,
    attempt: Preparation,
  ) {
    const fs = this.runtime.filesystem
    ensureLive(this.runtime, attempt)
    const entry = listing ? listing.get(name(path)) : await fs.lookup(path)
    ensureLive(this.runtime, attempt)
    if (entry && entry.kind !== kind.file) throw collision(path)
    if (entry) return borrow(fs, path, bytes, attempt.controller.signal)
    await fs.writeFile(path, bytes, { exclusive: true })
    this.owned.set(path, bytes)
    this.pendingDrain = true
  }

  async cleanup() {
    if (this.runtime.disposed) {
      this.owned.clear()
      return
    }
    if (!this.owned.size && !this.pendingDrain) return
    const errors: unknown[] = []
    // A failed lookup is unknown and retried. A replaced directory retires the whole subtree.
    const safe = new Map<string, boolean | undefined>([["", true]])
    const fs = this.runtime.filesystem
    const check = async (path: string) => {
      const ancestor = safe.get(parent(path))
      if (this.runtime.disposed || !ancestor) {
        safe.set(path, ancestor)
        return
      }
      try {
        safe.set(path, (await fs.lookup(path))?.kind === kind.directory)
      } catch (error) {
        errors.push(error)
      }
    }
    for (const level of ancestors(this.owned.keys())) await parallel(level, check)
    await parallel(this.owned, async ([path, bytes]) => {
      const valid = safe.get(parent(path))
      if (this.runtime.disposed || valid === undefined) return
      try {
        if (valid) await fs.remove(path, { ifContent: bytes })
        this.owned.delete(path)
      } catch (error) {
        errors.push(error)
      }
    })
    this.pendingDrain = !this.runtime.disposed
    if (this.pendingDrain)
      await fs.drain().then(
        () => {
          this.pendingDrain = false
        },
        (error: unknown) => errors.push(error),
      )
    if (errors.length) throw new AggregateError(errors, "Python payload cleanup failed")
  }
}
