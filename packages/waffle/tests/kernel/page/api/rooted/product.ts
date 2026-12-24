/** What the tests of folders have in common: a runtime, and short words for what a product does with it. */
import { expect } from "bun:test"
import type { FileStage, RootedFilesystem } from "../../../../../kernel/page/types/rooted.ts"
import {
  type Files,
  Kernel,
  OpenFlag,
  P,
  PAGE_OWNER,
  ProcState,
  ROOT_INO,
  Volumes,
} from "../../../core.ts"
import { MemoryFile } from "../../../../store/memory-file.ts"
import { Disk, fileRuntime, type FileRuntime, type Wanted } from "../files/file-runtime.ts"

export const bytesOf = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text)
export const textOf = (bytes: Uint8Array): string => new TextDecoder().decode(bytes)

const made: FileRuntime[] = []
/** Each file of tests calls this after each test. No runtime leaves anything open. */
export async function endAll(): Promise<void> {
  for (const { runtime, open } of made.splice(0)) {
    await runtime.dispose()
    expect(open()).toBe(0)
  }
}
export async function start(wanted: Wanted = {}): Promise<FileRuntime> {
  const all = await fileRuntime(wanted)
  made.push(all)
  await all.filesystem.ready()
  return all
}
/** The next page, after this one was gone in the middle of its work. It finds what the disk had by then. */
export async function afterCrash(file: MemoryFile): Promise<FileRuntime> {
  const left = new MemoryFile(file.crashed(() => false))
  await endAll()
  return start({ disk: Disk.CALM, file: left })
}
/** What only root can do. */
export async function asRoot(files: Files, work: () => number): Promise<void> {
  files.actFor(0, 0)
  expect(await files.patient(work)).toBeGreaterThanOrEqual(0)
}
/** Another volume, which is only in memory. */
export async function mountAt(files: Files, path: string): Promise<void> {
  await asRoot(files, () => files.mkdir(ROOT_INO, path, 0o755))
  await asRoot(files, () => new Volumes(files).mount(path))
}

export const visible = (operation: string) => ({ operation, durability: "visible" }) as const
export const durable = (operation: string) => ({ operation, durability: "durable" }) as const

/** Closes it when the work is over, whatever has come of that. */
export async function closing<T>(what: { close(): Promise<void> }, work: Promise<T>): Promise<T> {
  try {
    return await work
  } finally {
    await what.close()
  }
}
export async function read(
  root: RootedFilesystem,
  path: string,
  maxBytes?: number,
): Promise<string> {
  return textOf((await root.readFile(path, maxBytes === undefined ? {} : { maxBytes })).bytes)
}
/** How many processes there are, with those of the page. */
export function processes({ memory, at }: FileRuntime): number {
  const kernel = new Kernel(memory, at, PAGE_OWNER + 5)
  const states = Array.from({ length: kernel.procHigh }, (_, slot) => kernel.proc(slot, P.State))
  return states.filter((state) => state === ProcState.Running).length
}
export async function write(root: RootedFilesystem, path: string, text: string): Promise<void> {
  const file = await root.open(path, { access: "write", create: true, truncate: true })
  await file.write(bytesOf(text))
  await file.close()
}
export async function names(root: RootedFilesystem, path: string): Promise<string[]> {
  const all: string[] = []
  for await (const page of root.readdir(path)) all.push(...page.map(({ name }) => textOf(name)))
  return all.toSorted()
}
export async function stageOf(
  root: RootedFilesystem,
  text: string,
  mode?: number,
): Promise<FileStage> {
  const stage = await root.stageFile(mode === undefined ? undefined : { mode })
  await stage.write(bytesOf(text))
  await stage.finish()
  return stage
}
/** Files that wait for a name, where new files do that. Nobody but root sees them. */
export function waiting({ files }: FileRuntime): string[] {
  files.actFor(0, 0)
  const flags = OpenFlag.DIRECTORY | OpenFlag.READ
  const handle = files.open(ROOT_INO, "/.waffle-replace", flags, 0)
  const all: string[] = []
  if (handle < 0) return all
  expect(files.readdir(handle, 0, (name) => all.push(name) > 0)).toBeGreaterThanOrEqual(0)
  files.close(handle)
  return all.filter((name) => name.startsWith("s"))
}
export function abortable(): { signal: AbortSignal; abort: () => void } {
  const controller = new AbortController()
  return { signal: controller.signal, abort: () => controller.abort() }
}
