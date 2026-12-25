/**
 * Another Worker in the system of a host, in the same thread, with one process of root. With it a test makes the files for the
 * programs that the host runs, and looks at what they leave. It does that with calls of a program, as they do it themselves.
 */
import type { SuspendHost } from "../../kernel/worker/suspend-host.ts"
import { Access, HandleField, Head, type Kernel, P, Task } from "./core.ts"
import { coreFile } from "./core/files.ts"
import { chooseCore, memories } from "./core/version.ts"
import { AT_CWD, newWorker, type World } from "./world.ts"

type Hosted = Pick<SuspendHost, "kernel" | "core">
/** None of the tests gives it to a host. */
const WORKER = 6
const scenes = new WeakMap<Kernel, Promise<World>>()

/** The same one each time. */
export function sceneOf(host: Hosted): Promise<World> {
  const known = scenes.get(host.kernel)
  if (known) return known
  const made = newScene(host)
  scenes.set(host.kernel, made)
  return made
}
async function newScene({ kernel: { memory, at }, core }: Hosted): Promise<World> {
  if (core) memories.set(memory, core.modules.tables)
  await chooseCore(process.env.LAB_CORE, coreFile)
  const tasks: Task[] = []
  const scene = newWorker(memory, at, WORKER, tasks)
  // This Worker keeps its own, and the next test file may need the usual one.
  void chooseCore(undefined, coreFile)
  const { kernel } = scene
  const slot = kernel.createHost(WORKER)
  if (slot < 0) throw new Error(`no process: ${slot}`)
  // It stands for a program, which gets no more than one.
  kernel.setProc(slot, P.IsPage, 0)
  const root = new Task(slot, kernel.proc(slot, P.Pid))
  tasks.push(root)
  scene.seat.proc = root
  if (scene.by.chdir(root, "/") !== 0) throw new Error("no directory to work in")
  return scene
}

/** Gives a file so many bytes. What is new in it takes no room. */
export function resize({ by, tasks: [root] }: World, path: string, bytes: number): void {
  const fd = by.open(root!, AT_CWD, path, true, 0, Access.Write, 0, 0)
  const errno = fd < 0 ? fd : by.truncate(root!, fd, bytes)
  if (errno !== 0) throw new Error(`${path} can't have ${bytes} bytes: ${errno}`)
  by.close(root!, fd)
}
/** How many files are open in the whole system, by programs or by the Workers themselves. */
export function openFiles({ store, at }: World): number {
  let count = 0
  for (let handle = 1; handle < store[Head.HANDLE_HIGH]!; handle++)
    if (store[at.handle + handle * HandleField.WORDS + HandleField.INODE] !== 0) count++
  return count
}
