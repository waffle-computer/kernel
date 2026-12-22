/// <reference lib="webworker" />
import { NodeKinds } from "../../../../packages/waffle/core/node-kinds.js"
import { FaultingMemoryDisk } from "../../../../packages/waffle/vfs/diskfs/disk.js"
import { DiskfsDriver } from "../../../../packages/waffle/vfs/diskfs/engine.js"
import { OpfsExtentDisk } from "../../../../packages/waffle/vfs/diskfs/opfs-disk.js"
import { attachOpfsIoWorkerPort } from "../../../../packages/waffle/vfs/diskfs/opfs-io-worker.js"
import { VfsEngine } from "../../../../packages/waffle/vfs/engine.js"
import type { VfsOpenFile } from "../../../../packages/waffle/vfs/ofd.js"
import type { VfsRootedFilesystem } from "../../../../packages/waffle/vfs/rooted.js"
import { TmpfsBudget } from "../../../../packages/waffle/vfs/tmpfs-budget.js"
import { TmpfsDriver } from "../../../../packages/waffle/vfs/tmpfs.js"
import { OpenFlag, ROOT_INO } from "../store.ts"
import { buildTree, seedTree, TreeFile } from "../tree-input.ts"
import { TreeStore } from "../tree-store.ts"
import { CallKind, runProgram, TraceRow } from "../wasi.ts"
import { summary } from "./stats.ts"

type Row = Omit<TraceRow, "args"> & { args: (string | number)[] }
const NAME = "x"

/** What the real `cp` asks for, with every path made absolute. */
async function record(files: readonly TreeFile[]): Promise<Row[]> {
  const cp = await WebAssembly.compileStreaming(fetch("/cp.wasm"))
  const store = new TreeStore()
  seedTree(store, files)
  const trace: TraceRow[] = []
  const got = runProgram({ module: cp, args: ["cp", "-r", "tree", NAME], store, cwd: "/work", trace })
  if (got.code !== 0) throw new Error(got.stderr)
  const paths = new Map<number, string>([[ROOT_INO, ""]])
  const visit = (ino: number): void => {
    for (const [name, entry] of store.nodes.get(ino)!.entries!) {
      if (!entry.node.entries) continue
      paths.set(entry.node.ino, `${paths.get(ino)}/${name}`)
      visit(entry.node.ino)
    }
  }
  visit(ROOT_INO)
  const pathed = new Set<string>([CallKind.OPEN, CallKind.STAT, CallKind.MKDIR, CallKind.CHMOD, CallKind.READLINK])
  return trace.map((row) => {
    if (!pathed.has(row.call)) return row as Row
    const [dir, path, ...rest] = row.args as [number, string, ...number[]]
    return { ...row, args: [path.startsWith("/") ? path : `${paths.get(dir)}/${path}`, ...rest] }
  })
}

class Replay {
  private readonly open = new Map<number, VfsOpenFile>()
  readonly spent = new Map<string, { ms: number; calls: number }>()
  private readonly buffer = new Uint8Array(1 << 20)
  constructor(private readonly root: VfsRootedFilesystem) {}

  async run(trace: readonly Row[], split: boolean): Promise<void> {
    for (const row of trace) {
      const started = split ? performance.now() : 0
      let failed = false
      try {
        await this.one(row)
      } catch (error) {
        failed = true
        if (row.result >= 0) throw new Error(`${row.call} ${row.args.join(" ")}: ${(error as Error).message}`)
      }
      if (!failed && row.result < 0) throw new Error(`${row.call} ${row.args.join(" ")} should fail with ${row.result}`)
      if (!split) continue
      const spent = this.spent.get(row.call) ?? { ms: 0, calls: 0 }
      spent.ms += performance.now() - started
      spent.calls++
      this.spent.set(row.call, spent)
    }
  }

  private async one({ call, args, result }: Row): Promise<unknown> {
    const path = args[0] as string
    switch (call) {
      case CallKind.STAT: return this.root.stat(path, { follow: args[1] !== 0 })
      case CallKind.MKDIR: return this.root.mkdir(path, { mode: 0o755 })
      case CallKind.CHMOD: return this.root.chmod(path, 0o755)
      case CallKind.READLINK: return this.root.readlink(path)
      case CallKind.OPEN: return void this.open.set(result, await this.openFile(path, args[1] as number))
    }
    const file = this.open.get(args[0] as number)
    if (!file) throw new Error(`${call} on ${args[0]}, which is not open`)
    switch (call) {
      case CallKind.FSTAT: return file.stat()
      case CallKind.READ: return file.read(this.buffer.subarray(0, Math.min(this.buffer.length, args[1] as number)), { offset: BigInt(args[2] as number) })
      case CallKind.WRITE: return file.write(this.buffer.subarray(0, args[1] as number), { offset: BigInt(args[2] as number) })
      case CallKind.READDIR: return this.list(args)
      case CallKind.CLOSE: this.open.delete(args[0] as number); return file.close()
      case CallKind.UTIMES: return undefined
      default: throw new Error(`no replay for ${call}`)
    }
  }
  private dirs = new Map<VfsOpenFile, string>()

  private async openFile(path: string, flags: number): Promise<VfsOpenFile> {
    const reads = (flags & OpenFlag.READ) !== 0 || (flags & OpenFlag.WRITE) === 0
    const writes = (flags & OpenFlag.WRITE) !== 0
    const access = reads && writes ? "readwrite" : writes ? "write" : "read"
    const file = await this.root.open(path, {
      access, create: (flags & OpenFlag.CREAT) !== 0, exclusive: (flags & OpenFlag.EXCL) !== 0, truncate: (flags & OpenFlag.TRUNC) !== 0,
      directory: (flags & OpenFlag.DIRECTORY) !== 0, noFollow: (flags & OpenFlag.NOFOLLOW) !== 0, mode: 0o644,
    })
    this.dirs.set(file, path)
    return file
  }
  private async list(args: Row["args"]): Promise<void> {
    if (args[1] !== 0) return
    await this.root.readdirPage(this.dirs.get(this.open.get(args[0] as number)!)!)
  }
}

async function measure(engine: VfsEngine, files: readonly TreeFile[], trace: readonly Row[], budget: number, durable: boolean): Promise<unknown> {
  const root = await engine.openRoot("/")
  await root.mkdir("/work", { mode: 0o755 })
  await root.mkdir("/work/tree", { mode: 0o755 })
  const made = new Set<string>()
  for (const file of files) {
    const path = `/work/tree/${file.rel}`
    const dir = path.slice(0, path.lastIndexOf("/"))
    if (!made.has(dir)) await root.mkdir(dir, { mode: 0o755 })
    made.add(dir)
    const h = await root.open(path, { access: "write", create: true, mode: 0o644 })
    await h.write(file.bytes)
    await h.close()
  }
  await root.sync()
  const total: number[] = []
  const sync: number[] = []
  const calls: Record<string, number[]> = {}
  const end = performance.now() + budget
  for (let i = 0; i < 40 && (i < 6 || performance.now() < end); i++) {
    const replay = new Replay(root)
    // Every third run times each call; the others only the whole, without the cost of the clock.
    const split = i % 3 === 2
    const started = performance.now()
    await replay.run(trace, split)
    const ms = performance.now() - started
    if (!split) total.push(ms)
    for (const [call, spent] of replay.spent) (calls[call] ??= []).push((spent.ms * 1000) / spent.calls)
    if (durable) {
      const t = performance.now()
      await root.sync()
      sync.push(performance.now() - t)
    }
    const copied = await root.stat(`/work/${NAME}/${files[7]!.rel}`)
    if (Number(copied.size) !== files[7]!.bytes.length) throw new Error(`copy has ${copied.size} bytes`)
    await removeTree(root, `/work/${NAME}`)
  }
  return {
    "replayed cp (ms)": summary(total.slice(1)),
    ...(durable ? { "sync after it (ms)": summary(sync.slice(1)) } : {}),
    "one call (us)": Object.fromEntries(Object.entries(calls).map(([call, t]) => [call, summary(t)])),
  }
}
async function removeTree(root: VfsRootedFilesystem, path: string): Promise<void> {
  const text = new TextDecoder()
  for await (const page of root.readdir(path)) {
    for (const entry of page) {
      const child = `${path}/${text.decode(entry.name)}`
      if (entry.kind === NodeKinds.DIRECTORY) await removeTree(root, child)
      else await root.unlink(child)
    }
  }
  await root.rmdir(path)
}

async function engineOn(kind: string): Promise<{ engine: VfsEngine; disk?: FaultingMemoryDisk }> {
  const engine = new VfsEngine()
  if (kind === "tmpfs") {
    await engine.mount({ at: "/", driver: new TmpfsDriver({ budget: new TmpfsBudget(256 << 20) }) })
    return { engine }
  }
  if (kind === "diskfs-memory") {
    const disk = new FaultingMemoryDisk()
    await engine.mount({ at: "/", driver: await DiskfsDriver.open(disk, { formatIfEmpty: true }) })
    return { engine, disk }
  }
  const channel = new MessageChannel()
  attachOpfsIoWorkerPort(channel.port2)
  const disk = await OpfsExtentDisk.open({ port: channel.port1, dirName: `engine-${Date.now()}`, incarnation: 1, create: true, maxHandles: 8, handoffMs: 1000 })
  await engine.mount({ at: "/", driver: await DiskfsDriver.open(disk, { formatIfEmpty: true }) })
  return { engine }
}

addEventListener("message", async (event: MessageEvent<{ kind: string; budget: number }>) => {
  const { kind, budget } = event.data
  try {
    const { files } = buildTree()
    const trace = await record(files)
    const counts: Record<string, number> = {}
    for (const row of trace) counts[row.call] = (counts[row.call] ?? 0) + 1
    const { engine, disk } = await engineOn(kind)
    const result = await measure(engine, files, trace, budget, kind !== "tmpfs")
    postMessage({ ok: { calls: counts, ...(result as object), ...(disk ? { writes: disk.writeCount, flushes: disk.flushCount, publishes: disk.publishCount } : {}) } })
  } catch (error) {
    postMessage({ error: String((error as Error).stack ?? error) })
  }
})
