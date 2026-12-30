/** Drive the Rust disk helpers in a separate Worker. A commit is requested
 * synchronously between allocation steps, while the kernel lock is free. */
import type { Tables } from "../../../kernel/core/tables.ts"
import type { SharedDisk } from "../../../store/disk/disk.ts"
import { openVolume } from "../../../store/disk/volume.ts"
import { MemoryFile } from "../../store/memory-file.ts"
import { DISK_OWNER, type KernelLayout, ROOT_INO } from "../core.ts"
import { diskSide } from "../disk-side.ts"
import { memories, chooseCore } from "./version.ts"
import { coreFile } from "./files.ts"

enum Operation {
  Mount,
  Save,
  Load,
}
enum Result {
  Waiting,
  Failed,
  Done,
}
interface Mount {
  readonly op: Operation.Mount
  readonly at: KernelLayout
  readonly tables: Tables
}
type Request = Mount | { readonly op: Operation.Save } | { readonly op: Operation.Load }
type Message = Request & { readonly reply: Int32Array }
const HANG_CAP_MS = 30_000
const OWNER = DISK_OWNER + 1

export class AllocationDisk {
  private readonly worker = new Worker(import.meta.url)
  private readonly reply = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  private ask(request: Request): void {
    const { reply } = this
    Atomics.store(reply, 0, Result.Waiting)
    this.worker.postMessage({ ...request, reply })
    Atomics.wait(reply, 0, Result.Waiting, HANG_CAP_MS)
    if (Atomics.load(reply, 0) !== Result.Done)
      throw new Error(`disk failed to ${Operation[request.op]}`)
  }
  readonly mount = (memory: SharedArrayBuffer, at: KernelLayout): void => {
    const tables = memories.get(memory)
    if (!tables) throw new Error("no Rust tables")
    this.ask({ op: Operation.Mount, at, tables })
  }
  save(): void {
    this.ask({ op: Operation.Save })
  }
  readonly load = (): void => this.ask({ op: Operation.Load })
  end(): void {
    this.worker.terminate()
  }
}

if (!Bun.isMainThread) {
  const file = new MemoryFile()
  let disk: SharedDisk
  const ready = chooseCore(process.env.LAB_CORE, coreFile)
  async function handle(request: Request): Promise<void> {
    if (request.op === Operation.Load) {
      disk.serveLoads()
      return
    }
    if (request.op === Operation.Save) {
      const errno = disk.commit()
      if (errno !== 0) throw new Error(`save: ${errno}`)
      return
    }
    await ready
    const { at, tables } = request
    const memory = tables.tables.buffer as unknown as SharedArrayBuffer
    memories.set(memory, tables)
    const side = diskSide(memory, at)
    disk = side.wakes(openVolume(memory, at, OWNER, file, undefined, undefined, side.make))
    if (disk.loader.names(ROOT_INO) !== 0) throw new Error("cannot load root")
  }
  function answer(reply: Int32Array, result: Result): void {
    Atomics.store(reply, 0, result)
    Atomics.notify(reply, 0)
  }
  addEventListener("message", ({ data }: MessageEvent<Message>) => {
    void handle(data).then(
      () => answer(data.reply, Result.Done),
      (error: unknown) => {
        console.error(error)
        answer(data.reply, Result.Failed)
      },
    )
  })
}
