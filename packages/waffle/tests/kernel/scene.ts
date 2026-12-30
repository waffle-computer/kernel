/**
 * Another Worker in the system of a host, in the same thread, with one process of root. With it a test makes the files for the
 * programs that the host runs, and looks at what they leave. It does that with calls of a program, as they do it themselves.
 */
import { endProcess, programTask } from "./processes.ts"
import { type afterAll, test } from "bun:test"
import type { SuspendHost } from "../../kernel/worker/suspend-host.ts"
import { nsAt } from "../../store/time.ts"
import { Access } from "../../kernel/tables/layout.ts"
import { FileSystem } from "../../kernel/abi/file-calls.ts"
import { HandleField, type Kernel } from "./core.ts"
import { Head, InodeField } from "../../kernel/tables/store.ts"
import { keyOf } from "../../kernel/worker/task/program-facts.ts"
import { Core, coreNamed } from "./core/builds.ts"
import { coreFile } from "./core/files.ts"
import { chooseCore, forgetCore, memories } from "./core/version.ts"
import { AT_CWD, newWorker, type World } from "./world.ts"

type Hosted = Pick<SuspendHost, "kernel" | "core">
/** None of the tests gives it to a host. */
const WORKER = 6
const scenes = new WeakMap<Kernel, Promise<World>>()
/** Whether the file that runs has asked for its core. */
let isChosen = false

/**
 * All small kernels of this test file get the core that `LAB_CORE` names, or the one in TypeScript when what the file tries is only
 * there. Call it before the first test: with a core in Rust, no kernel is made without it. The next file may run in the same process,
 * and has to choose too, so this one forgets its core `atEnd`.
 */
export async function chooseForFile(
  atEnd: typeof afterAll,
  core = coreNamed(process.env.LAB_CORE),
): Promise<Core> {
  isChosen = true
  await chooseCore(core, coreFile)
  atEnd(() => {
    isChosen = false
    forgetCore()
  })
  return core
}

/** For a test that does something at each step of a Worker. Of the two builds in Rust only the one for tests has steps. */
export const testSteps = test.skipIf(coreNamed(process.env.LAB_CORE) === Core.RUST)
/** Only for one that hangs. Some tests that go through every step can take over 30 seconds in CI. */
export const ALL_STEPS_HANG_MS = 180_000

/** The same one each time. */
export function sceneOf(host: Hosted): Promise<World> {
  const known = scenes.get(host.kernel)
  if (known) return known
  const made = newScene(host)
  scenes.set(host.kernel, made)
  return made
}
async function newScene(host: Hosted): Promise<World> {
  const scene = await besideHost(host)
  beginRoot(scene)
  return scene
}
/** The Worker without its process. A host whose programs count all processes needs that, see `beginRoot`. */
export async function besideHost(
  { kernel: { memory, at }, core }: Hosted,
  worker = WORKER,
): Promise<World> {
  if (core) memories.set(memory, core.modules)
  await chooseCore(process.env.LAB_CORE, coreFile)
  const scene = newWorker(memory, at, worker, [])
  // This Worker keeps its own, and the next test file may need the usual one.
  if (!isChosen) forgetCore()
  return scene
}
/** Its process of root. Whoever needs it only for a moment ends it with `endRoot`, and may begin another one. */
export function beginRoot(scene: World): void {
  const { kernel, tasks } = scene
  const root = programTask(kernel)
  tasks.push(root)
  scene.seat.proc = root
  if (scene.by.chdir(root, "/") !== 0) throw new Error("no directory to work in")
}
export function endRoot({ kernel, tasks }: World): void {
  for (const { slot } of tasks.splice(0)) endProcess(kernel, slot, 0)
}

/** Gives a file so many bytes. What is new in it takes no room. */
export function resize({ by, tasks: [root] }: World, path: string, bytes: number): void {
  const fd = by.open(root!, AT_CWD, path, true, 0, Access.Write, 0, 0)
  const errno = fd < 0 ? fd : by.truncate(root!, fd, bytes)
  if (errno !== 0) throw new Error(`${path} can't have ${bytes} bytes: ${errno}`)
  by.close(root!, fd)
}
/** Under what a Worker keeps the program in a file. */
export async function keyOfFile(host: Hosted, path: string): Promise<string> {
  const scene = await sceneOf(host)
  const { store, at, root } = scene
  const file = root.look(path)
  const row = at.inode + scene.rowOf(file) * InodeField.WORDS
  const version = nsAt(store, row + InodeField.CONTENTS)
  return keyOf({ volume: file.dev - FileSystem.FILES, ino: file.ino, version })
}
/** How many files are open in the whole system, by programs or by the Workers themselves. */
export function openFiles({ store, at }: World): number {
  let count = 0
  for (let handle = 1; handle < store[Head.HANDLE_HIGH]!; handle++)
    if (store[at.handle + handle * HandleField.WORDS + HandleField.INODE] !== 0) count++
  return count
}
