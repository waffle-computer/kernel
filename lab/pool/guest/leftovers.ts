// Does a program find bytes that an earlier, unrelated one left in this Worker? bun guest/leftovers.ts
// Everything runs in this one thread, so the check can look into the Worker's kept state.
import { Kernel, WaitFor } from "../kernel/kernel.ts"
import { FD_PREOPEN, FileKind, Job, KERNEL_BYTES, NONE } from "../kernel/layout.ts"
import { localPrograms } from "../shell/local.ts"
import { packStrings } from "./args.ts"
import { Tree } from "./files.ts"
import type { Image } from "./image.ts"
import { ForkPlacement, WorkerHost } from "./worker-host.ts"

const MARK = 0xab
const DRIVER = 0
const POOL = 1
interface Kept {
  readonly spare: Image | undefined
  readonly memories: WebAssembly.Memory[]
}
const programs = await localPrograms(process.argv.includes("given"))
const shared = new SharedArrayBuffer(KERNEL_BYTES)
const driver = new Kernel(shared, DRIVER)
const kernel = new Kernel(shared, POOL)
const host = new WorkerHost(kernel, new Tree(programs.map(({ name }) => name), {}), programs, {
  fork: ForkPlacement.Alone,
  reuse: true,
  spins: 0,
  trace: false,
  pipeBlocks: 16,
})
for (const index of programs.keys()) kernel.addModule(index)
const slot = driver.createHost(DRIVER)
const input = driver.open(slot, FileKind.Null, 0)
const root = driver.open(slot, FileKind.Directory, 0, FD_PREOPEN)
const out = new Int32Array(2)

function shell(script: string): number {
  const record = packStrings(["dash", "-c", script], ["PATH=/usr/bin:/bin"])
  const block = driver.reserve(slot, record.length)
  if (block === NONE) throw new Error("no block")
  driver.data(block, record.length).set(record)
  const pid = driver.spawn(slot, [input, input, input, root], { kind: Job.Exec, module: 0, block, value: 0, bytes: record.length, arena: 0, from: 0 })
  host.drain()
  driver.wait(slot, WaitFor.Pid, pid, true, out)
  if (out[0] !== pid) throw new Error(`shell ${pid} did not end`)
  return out[1]!
}
const kept = () => host as unknown as Kept
const marked = (bytes: Uint8Array) => bytes.reduce((count, byte) => count + Number(byte === MARK), 0)

const before = shell("(exit 3); exit $?")
const spare = kept().spare
if (!spare) throw new Error("no instance was kept")
// dash's own data has a few such bytes.
const own = marked(new Uint8Array(spare.exports.memory.buffer))
// As if the first shell's child had used its stack deeply.
new Uint8Array(spare.exports.memory.buffer).fill(MARK, 1024, 4 << 20)
const after = shell("(exit 4); exit $?")
const same = kept().spare?.exports === spare.exports
const left = marked(new Uint8Array(kept().spare!.exports.memory.buffer)) - own
console.log(JSON.stringify({ statuses: [before >> 8, after >> 8], sameInstance: same, bytesOfTheOtherShell: left }))
process.exit(left > 0 || before >> 8 !== 3 || after >> 8 !== 4 ? 1 : 0)
