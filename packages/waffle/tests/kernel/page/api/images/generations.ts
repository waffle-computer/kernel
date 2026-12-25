/**
 * Whole systems in one volume, as a product keeps them: each in a folder of its own, and one link that says which of them it is.
 * The names that programs know lead through that link, so one change of it changes all of them. Only the package's own calls.
 */
import type {
  EntryVersion,
  ReconcileResult,
  RootedFilesystem,
} from "../../../../../kernel/page/types/rooted.ts"

const SYSTEMS = "systems"
const CURRENT = `${SYSTEMS}/current`
const EXECUTABLE = 0o755
export type Contents = Readonly<Record<string, Uint8Array<ArrayBuffer>>>

const folderOf = (path: string): string => path.slice(0, path.lastIndexOf("/"))
export const placeOf = (id: string): string => `${SYSTEMS}/all/${id}`

/** All of a system, on the disk before anybody can use it. */
export async function publish(root: RootedFilesystem, id: string, files: Contents): Promise<void> {
  const draft = `${SYSTEMS}/draft-${id}`
  await root.mkdir(`${SYSTEMS}/all`, { recursive: true })
  await root.mkdir(draft)
  for (const [path, bytes] of Object.entries(files)) {
    await root.mkdir(folderOf(`${draft}/${path}`), { recursive: true })
    const options = { operation: `${id}/${path}`, durability: "visible", mode: EXECUTABLE } as const
    await root.replaceFile(`${draft}/${path}`, bytes, { ...options, exclusive: true })
  }
  await root.rename(draft, placeOf(id), { noReplace: true })
  await root.sync()
}
/** From now on every start of a program has this system. It is on the disk when this answers. */
export async function select(
  root: RootedFilesystem,
  id: string,
  operation: string,
  before?: EntryVersion,
): Promise<EntryVersion> {
  const condition = before ? { ifVersion: before } : ({ exclusive: true } as const)
  const options = { ...condition, operation, durability: "durable" } as const
  return (await root.replaceSymlink(CURRENT, `all/${id}`, options)).version
}
/** Once for each folder that a system has. */
export async function lead(root: RootedFilesystem, folder: string): Promise<void> {
  if (folder.includes("/")) await root.mkdir(folderOf(folder), { recursive: true })
  await root.symlink(`/${CURRENT}/${folder}`, folder)
}
export interface Selected {
  readonly id: string
  readonly version: EntryVersion
}
export async function selected(root: RootedFilesystem): Promise<Selected> {
  const { version } = await root.stat(CURRENT, { follow: false })
  const target = new TextDecoder().decode(await root.readlink(CURRENT))
  return { id: target.slice(target.lastIndexOf("/") + 1), version }
}
export const wasDone = async (
  root: RootedFilesystem,
  operation: string,
): Promise<ReconcileResult["status"]> => (await root.reconcile(operation)).status

/** Every name in a system, with the version of what has it. Whatever anybody changes there changes this. */
export async function census(root: RootedFilesystem, folder: string): Promise<string[]> {
  const all: string[] = []
  for await (const page of root.readdir(folder))
    for (const { name, kind } of page) {
      const path = `${folder}/${new TextDecoder().decode(name)}`
      const { version, uid, mode } = await root.stat(path, { follow: false })
      all.push(JSON.stringify([path, kind, uid, mode, version]))
      if (kind === "directory") all.push(...(await census(root, path)))
    }
  return all.toSorted()
}
