// A consumer that names every VFS value and type through the package entries alone.
import {
  Errno,
  MAX_BATCH_STAT_PATHS,
  VfsErrnoError,
  type CompletePublishOptions,
  type DirectoryEntry,
  type Durability,
  type EntryCondition,
  type ErrnoCode,
  type FileStage,
  type FilesystemWatchBatch,
  type FilesystemWatchOptions,
  type Publication,
  type RootedFilesystem,
  type StatManyOutcome,
  type VfsPathStat,
} from "@waffle-os/runtime"
import {
  Errno as WorkspaceErrno,
  MAX_BATCH_STAT_PATHS as WORKSPACE_MAX_BATCH_STAT_PATHS,
  VfsErrnoError as WorkspaceErrnoError,
  type CompletePublishOptions as WorkspaceCompletePublishOptions,
  type StatManyOutcome as WorkspaceStatManyOutcome,
} from "@waffle-os/runtime/workspaces"

/** @compileFixture Branches on errno codes, never on message text. */
export function isPublishConflict(error: unknown): boolean {
  const codes: readonly ErrnoCode[] = [Errno.ESTALE, WorkspaceErrno.EEXIST]
  if (!(error instanceof VfsErrnoError || error instanceof WorkspaceErrnoError)) return false
  return codes.includes(error.errno)
}

/** @compileFixture */
export function publish<D extends Durability>(
  root: RootedFilesystem,
  path: string,
  stage: FileStage,
  condition: EntryCondition,
  durability: D,
): Promise<Publication<D>> {
  return root.replaceFile(path, stage, { ...condition, operation: "op", durability })
}

/** @compileFixture */
export function publishBytes<D extends Durability>(
  root: RootedFilesystem,
  path: string,
  bytes: Uint8Array,
  options: CompletePublishOptions<D> & WorkspaceCompletePublishOptions<D>,
): Promise<Publication<D>> {
  return root.replaceFile(path, bytes, options)
}

/** @compileFixture */
export async function statBatch(
  root: RootedFilesystem,
  paths: readonly string[],
): Promise<readonly (StatManyOutcome & WorkspaceStatManyOutcome)[]> {
  if (paths.length > Math.min(MAX_BATCH_STAT_PATHS, WORKSPACE_MAX_BATCH_STAT_PATHS)) return []
  return root.statMany(paths, { follow: false })
}

/** @compileFixture */
export async function entries(
  root: RootedFilesystem,
): Promise<readonly (readonly [DirectoryEntry, VfsPathStat])[]> {
  const found: (readonly [DirectoryEntry, VfsPathStat])[] = []
  for await (const page of root.readdir(".")) {
    for (const entry of page) found.push([entry, await root.stat(entry.name)])
  }
  return found
}

/** @compileFixture */
export const onBatch: NonNullable<FilesystemWatchOptions["onBatch"]> = (
  batch: FilesystemWatchBatch,
) => void batch.events

type Host = typeof import("@waffle-os/runtime/adapter/host")
type Client = import("@waffle-os/runtime/adapter/host").VfsWorkerHostClient
type Filesystem = import("@waffle-os/runtime/adapter/host").SharedFilesystem
type Broker = import("@waffle-os/runtime/adapter/host").BrowserProcessBrokerOptions
type Router = NonNullable<ReturnType<NonNullable<Broker["currentSocketRouter"]>>>
type Lane = Awaited<ReturnType<Client["admitGuestLane"]>>
type SocketLane = Parameters<Router["attachWorker"]>[0]
type Allocation = Parameters<Host["allocateVfsIdentity"]>[0]
type Spawn = import("@waffle-os/runtime/adapter/host").SpawnRequest
type Ref = Awaited<ReturnType<Client["getProcessContext"]>>
type Same<A, B> = [A, B] extends [B, A] ? true : false
type Check<T extends true> = T

/** @compileFixture The source and NodeNext host contracts reject legacy fields and bigint keys. */
export type ContextKeyChecks = [
  Check<Same<Allocation["contextKey"], number | undefined>>,
  Check<Same<Extract<"context", keyof Allocation | keyof Lane | keyof SocketLane>, never>>,
  Check<Same<Lane["contextKey"], number>>,
  Check<Same<Lane["caller"]["contextKey"], number>>,
  Check<Same<SocketLane["contextKey"], number>>,
  Check<
    Same<
      NonNullable<Spawn["cwdContext"]>,
      { contextKey: number } | { forkParentContextKey: number }
    >
  >,
  Check<Same<Ref, { contextKey: number; contextIncarnation: bigint }>>,
  Check<Same<Parameters<Client["getProcessContext"]>, [number]>>,
  Check<Same<Parameters<Client["installSocketFds"]>[0]["contextKey"], number>>,
  Check<Same<Parameters<Client["reserveSocketSlot"]>[0]["contextKey"], number>>,
  Check<Same<Parameters<Client["bindProcessSocketPath"]>[0]["contextKey"], number>>,
  Check<Same<Parameters<Client["connectProcessSocketPath"]>[0]["contextKey"], number>>,
  Check<Same<Parameters<Filesystem["exitSpawned"]>, [number, number?]>>,
  Check<Same<Parameters<NonNullable<Broker["filesystem"]["exitSpawned"]>>, [number, number?]>>,
  Check<Same<import("@waffle-os/runtime/adapter/node").FilesystemIdentity["contextKey"], number>>,
  Check<Same<import("@waffle-os/runtime/adapter/worker").FilesystemIdentity["contextKey"], number>>,
]
