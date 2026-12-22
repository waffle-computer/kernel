import { Errno, isVfsErrnoError } from "../../../vfs/errno.js"
import { createOpfsWorkspacesApi } from "../../../vfs/public/browser-workspaces.js"
import type { WorkspacesApi, WorkspaceSession } from "../../../vfs/public/types.js"
import { bytesOf, describe, TINY, type Content } from "./content.js"
import { outcomeOf, type Outcome } from "./outcome.js"

/** A page of an app that keeps its files in workspaces, and opens each only to use it. */

let workspaces: WorkspacesApi

export function start(opfsIo: () => Worker): void {
  workspaces = createOpfsWorkspacesApi({ opfsSource: { opfsIo } })
}

export function create(name: string): Promise<Outcome<string>> {
  return outcomeOf(async () => (await workspaces.create({ name })).id)
}

export interface Listed {
  readonly id: string
  readonly name: string
}

export function list(): Promise<Outcome<readonly Listed[]>> {
  return outcomeOf(async () => {
    const listed = await workspaces.list()
    return listed.map(({ id, name }) => ({ id, name }))
  })
}

export function remove(id: string): Promise<Outcome<void>> {
  return outcomeOf(async () => {
    await workspaces.remove(id)
  })
}

async function inSession<T>(
  id: string,
  writable: boolean,
  use: (session: WorkspaceSession) => Promise<T>,
): Promise<T> {
  const session = await workspaces.open(id, { writable, onBusy: "wait" })
  try {
    return await use(session)
  } finally {
    await session.close()
  }
}

/** Save `content` as `file`, and call `saved` once the workspace promised to keep it. */
export function write(
  id: string,
  file: string,
  content: Content,
  saved: () => void,
): Promise<Outcome<void>> {
  return outcomeOf(() =>
    inSession(id, true, async ({ filesystem }) => {
      const operation = crypto.randomUUID()
      await filesystem.replaceFile(file, bytesOf(content), { operation, durability: "durable" })
      saved()
    }),
  )
}

export function deleteFile(id: string, file: string): Promise<Outcome<void>> {
  return outcomeOf(() =>
    inSession(id, true, async ({ filesystem }) => {
      await ifThere(filesystem.unlink(file))
    }),
  )
}

/** A quiet workspace collects its garbage after a second. */
const COLLECTED_MS = 1_500

/**
 * Leave a tiny file of all `files`, the first, call `saved` once the workspace promised to keep
 * that, and stay until it has given back the storage it needs no more.
 */
export function tidy(
  id: string,
  [kept, ...others]: readonly string[],
  saved: () => void,
): Promise<Outcome<void>> {
  return outcomeOf(() =>
    inSession(id, true, async ({ filesystem }) => {
      for (const file of others) await ifThere(filesystem.unlink(file))
      const operation = crypto.randomUUID()
      await filesystem.replaceFile(kept!, bytesOf(TINY), { operation, durability: "durable" })
      saved()
      await new Promise((resolve) => setTimeout(resolve, COLLECTED_MS))
    }),
  )
}

/** What each of `files` holds now. A file that is not there is left out. */
export function read(
  id: string,
  files: readonly string[],
): Promise<Outcome<Readonly<Record<string, string>>>> {
  return outcomeOf(() =>
    inSession(id, false, async ({ filesystem }) => {
      const found: Record<string, string> = {}
      for (const file of files) {
        const content = await ifThere(filesystem.readFile(file))
        if (content) found[file] = describe(content.bytes)
      }
      return found
    }),
  )
}

async function ifThere<T>(reading: Promise<T>): Promise<T | undefined> {
  try {
    return await reading
  } catch (error) {
    if (isVfsErrnoError(error) && error.errno === Errno.ENOENT) return undefined
    throw error
  }
}
