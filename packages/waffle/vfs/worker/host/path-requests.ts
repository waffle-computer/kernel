import type {
  CallerContext,
  ContextKey,
  ContentVersion,
  ExecutableCwdContext,
  FileIdentity,
  PathStat,
} from "../../types.js"
import { definedOptions } from "../remote-client.js"
import {
  KernelRequestType,
  readProcessContext,
  type KernelWorkerRequest,
  type Entry,
  type FileMatchResult,
  type HostAcquiredExecutableLease,
  type HostExecutableProbe,
  type HostFileIdentityRevision,
  type HostResolvedPath,
  type HostWriteFileResult,
  type InstalledSocketFd,
  type PosixBoundSocketPath,
  type PosixSocketKey,
  type ProcessContextRef,
  type ReservedSocketSlot,
  type SocketInstallSpec,
} from "../protocol.js"

type Body<T = KernelWorkerRequest> = T extends unknown ? Omit<T, "id"> : never

export function appendPage<T>(entries: T[], page: readonly T[]): void {
  for (const entry of page) entries.push(entry)
}

/** Page requests for files, socket paths and descriptor installation over one host transport. */
export abstract class HostPathRequests {
  protected abstract call(body: Body): Promise<unknown>
  protected abstract callAbortable(body: Body, signal?: AbortSignal): Promise<unknown>
  protected abstract callPaged<T>(body: Body, append: (result: T, page: T) => void): Promise<T>
  stat(path: string, follow = true): Promise<PathStat> {
    return this.call({ type: KernelRequestType.STAT, path, follow }) as Promise<PathStat>
  }

  readFile(path: string, maxBytes?: number): Promise<Uint8Array> {
    return this.call({
      type: KernelRequestType.READ_FILE,
      path,
      ...(maxBytes !== undefined ? { maxBytes } : {}),
    }) as Promise<Uint8Array>
  }

  writeFile(
    path: string,
    bytes: Uint8Array,
    options: {
      readonly durable?: boolean
      readonly programMarker?: true
      readonly exclusive?: boolean
      readonly mode?: number
      readonly ifContent?: Uint8Array
      readonly ifIdentity?: FileIdentity
      readonly ifContentVersion?: ContentVersion
    } = {},
  ): Promise<HostWriteFileResult> {
    return this.call({
      type: KernelRequestType.WRITE_FILE,
      path,
      bytes,
      ...definedOptions(options),
    }) as Promise<HostWriteFileResult>
  }

  chmod(path: string, mode: number): Promise<void> {
    return this.call({ type: KernelRequestType.CHMOD, path, mode }) as Promise<void>
  }

  mkdir(
    path: string,
    options: { readonly recursive?: boolean; readonly mode?: number } = {},
  ): Promise<void> {
    return this.call({
      type: KernelRequestType.MKDIR,
      path,
      ...definedOptions(options),
    }) as Promise<void>
  }

  unlink(path: string): Promise<void> {
    return this.call({ type: KernelRequestType.UNLINK, path }) as Promise<void>
  }

  rmdir(path: string): Promise<void> {
    return this.call({ type: KernelRequestType.RMDIR, path }) as Promise<void>
  }

  remove(
    path: string,
    options: {
      readonly recursive?: boolean
      readonly ifContent?: Uint8Array
      readonly ifIdentity?: FileIdentity
      readonly ifContentVersion?: ContentVersion
    } = {},
  ): Promise<void> {
    return this.call({
      type: KernelRequestType.REMOVE,
      path,
      ...definedOptions(options),
    }) as Promise<void>
  }

  rename(from: string, to: string): Promise<void> {
    return this.call({ type: KernelRequestType.RENAME, from, to }) as Promise<void>
  }

  lookup(path: string): Promise<Entry | undefined> {
    return this.callPaged<Entry | undefined>(
      { type: KernelRequestType.LOOKUP, path },
      (entry, page) => {
        if (entry?.kind !== "dir" || page?.kind !== "dir") return
        for (const [name, child] of page.children) entry.children.set(name, child)
      },
    )
  }

  listFiles(path: string): Promise<readonly string[]> {
    return this.callPaged<string[]>({ type: KernelRequestType.LIST_FILES, path }, appendPage)
  }

  readlink(path: string): Promise<string> {
    return this.call({ type: KernelRequestType.READLINK, path }) as Promise<string>
  }

  resolvePath(path: string): Promise<HostResolvedPath | undefined> {
    return this.call({ type: KernelRequestType.RESOLVE_PATH, path }) as Promise<
      HostResolvedPath | undefined
    >
  }

  private callExecutablePath<T>(
    type:
      | typeof KernelRequestType.ACQUIRE_EXECUTABLE_LEASE
      | typeof KernelRequestType.PROBE_EXECUTABLE,
    path: string,
    cwd: ExecutableCwdContext | undefined,
    signal: AbortSignal | undefined,
  ): Promise<T | undefined> {
    return this.callAbortable(
      { type, path, ...(cwd !== undefined ? { cwd } : {}) },
      signal,
    ) as Promise<T | undefined>
  }

  acquireExecutableLease(
    path: string,
    cwd?: ExecutableCwdContext,
    signal?: AbortSignal,
  ): Promise<HostAcquiredExecutableLease | undefined> {
    return this.callExecutablePath(KernelRequestType.ACQUIRE_EXECUTABLE_LEASE, path, cwd, signal)
  }

  readExecutableLease(leaseId: number, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
    return this.call({
      type: KernelRequestType.READ_EXECUTABLE_LEASE,
      leaseId,
      maxBytes,
    }) as Promise<Uint8Array<ArrayBuffer>>
  }

  releaseExecutableLease(leaseId: number): Promise<void> {
    return this.call({
      type: KernelRequestType.RELEASE_EXECUTABLE_LEASE,
      leaseId,
    }) as Promise<void>
  }

  probeExecutable(
    path: string,
    cwd?: ExecutableCwdContext,
    signal?: AbortSignal,
  ): Promise<HostExecutableProbe | undefined> {
    return this.callExecutablePath(KernelRequestType.PROBE_EXECUTABLE, path, cwd, signal)
  }

  statFileIdentity(path: string): Promise<HostFileIdentityRevision | undefined> {
    return this.call({ type: KernelRequestType.STAT_FILE_IDENTITY, path }) as Promise<
      HostFileIdentityRevision | undefined
    >
  }

  matchFileContent(
    path: string,
    expected: Uint8Array,
    ifRevisions?: readonly {
      readonly fileIdentity: FileIdentity
      readonly contentVersion?: ContentVersion
    }[],
  ): Promise<FileMatchResult> {
    return this.call({
      type: KernelRequestType.MATCH_FILE_CONTENT,
      path,
      expected,
      ...(ifRevisions !== undefined ? { ifRevisions } : {}),
    }) as Promise<FileMatchResult>
  }

  symlink(target: string, path: string): Promise<void> {
    return this.call({ type: KernelRequestType.SYMLINK, target, path }) as Promise<void>
  }

  bindSocketPath(path: string): Promise<number> {
    return this.call({ type: KernelRequestType.BIND_SOCKET_PATH, path }) as Promise<number>
  }

  connectSocketPath(path: string): Promise<number> {
    return this.call({ type: KernelRequestType.CONNECT_SOCKET_PATH, path }) as Promise<number>
  }

  unbindSocketPath(path: string, expectedIno?: number): Promise<void> {
    return this.call({
      type: KernelRequestType.UNBIND_SOCKET_PATH,
      path,
      ...(expectedIno !== undefined ? { expectedIno } : {}),
    }) as Promise<void>
  }

  openDirHandle(path: string): Promise<{ readonly handle: number; readonly ino: number }> {
    return this.call({ type: KernelRequestType.OPEN_DIR_HANDLE, path }) as Promise<{
      readonly handle: number
      readonly ino: number
    }>
  }

  closeDirHandle(handle: number): Promise<void> {
    return this.call({ type: KernelRequestType.CLOSE_DIR_HANDLE, handle }) as Promise<void>
  }

  openSocketScope(
    contextKey: ContextKey,
    dirHandle: number,
    caller: CallerContext,
  ): Promise<{ readonly scopeId: number; readonly rootIno: number }> {
    return this.call({
      type: KernelRequestType.OPEN_SOCKET_SCOPE,
      contextKey,
      dirHandle,
      caller,
    }) as Promise<{
      readonly scopeId: number
      readonly rootIno: number
    }>
  }

  scopeBindSocket(scopeId: number, path: string): Promise<unknown> {
    return this.call({ type: KernelRequestType.SCOPE_BIND_SOCKET, scopeId, path })
  }

  scopeConnectSocket(scopeId: number, path: string): Promise<unknown> {
    return this.call({ type: KernelRequestType.SCOPE_CONNECT_SOCKET, scopeId, path })
  }

  scopeUnbindSocket(scopeId: number, bindingId: number, unlink: boolean): Promise<number> {
    return this.call({
      type: KernelRequestType.SCOPE_UNBIND_SOCKET,
      scopeId,
      bindingId,
      unlink,
    }) as Promise<number>
  }

  closeSocketScope(scopeId: number): Promise<void> {
    return this.call({ type: KernelRequestType.CLOSE_SOCKET_SCOPE, scopeId }) as Promise<void>
  }

  async getProcessContext(contextKey: ContextKey): Promise<ProcessContextRef> {
    const result = await this.call({
      type: KernelRequestType.GET_PROCESS_CONTEXT,
      contextKey,
    })
    return readProcessContext(result, contextKey)
  }

  installSocketFds(params: {
    readonly contextKey: ContextKey
    readonly contextIncarnation: bigint
    readonly ownerToken: number
    readonly endpoints: readonly SocketInstallSpec[]
  }): Promise<readonly InstalledSocketFd[]> {
    return this.call({
      type: KernelRequestType.INSTALL_SOCKET_FDS,
      contextKey: params.contextKey,
      contextIncarnation: params.contextIncarnation,
      ownerToken: params.ownerToken,
      endpoints: params.endpoints,
    }) as Promise<readonly InstalledSocketFd[]>
  }

  reserveSocketSlot(params: {
    readonly contextKey: ContextKey
    readonly contextIncarnation: bigint
    readonly ownerToken: number
  }): Promise<ReservedSocketSlot> {
    return this.call({
      type: KernelRequestType.RESERVE_SOCKET_SLOT,
      ...params,
    }) as Promise<ReservedSocketSlot>
  }

  commitSocketSlot(params: {
    readonly reservationId: number
    readonly endpointId: number
    readonly datagram: boolean
    readonly cloexec: boolean
    readonly nonBlock: boolean
    readonly rights: bigint
    readonly label?: string
  }): Promise<InstalledSocketFd> {
    return this.call({
      type: KernelRequestType.COMMIT_SOCKET_SLOT,
      reservationId: params.reservationId,
      endpointId: params.endpointId,
      datagram: params.datagram,
      cloexec: params.cloexec,
      nonBlock: params.nonBlock,
      rights: params.rights,
      ...(params.label !== undefined ? { label: params.label } : {}),
    }) as Promise<InstalledSocketFd>
  }

  cancelSocketSlot(reservationId: number): Promise<void> {
    return this.call({
      type: KernelRequestType.CANCEL_SOCKET_SLOT,
      reservationId,
    }) as Promise<void>
  }

  cancelWorkerSocketReservations(ownerToken: number): Promise<void> {
    return this.call({
      type: KernelRequestType.CANCEL_WORKER_SOCKET_RESERVATIONS,
      ownerToken,
    }) as Promise<void>
  }

  bindProcessSocketPath(params: {
    readonly contextKey: ContextKey
    readonly contextIncarnation: bigint
    readonly path: string
  }): Promise<PosixBoundSocketPath> {
    return this.call({
      type: KernelRequestType.BIND_PROCESS_SOCKET_PATH,
      ...params,
    }) as Promise<PosixBoundSocketPath>
  }

  commitSocketPath(rollbackId: number): Promise<void> {
    return this.call({ type: KernelRequestType.COMMIT_SOCKET_PATH, rollbackId }) as Promise<void>
  }

  rollbackSocketPath(rollbackId: number): Promise<void> {
    return this.call({ type: KernelRequestType.ROLLBACK_SOCKET_PATH, rollbackId }) as Promise<void>
  }

  connectProcessSocketPath(params: {
    readonly contextKey: ContextKey
    readonly contextIncarnation: bigint
    readonly path: string
  }): Promise<PosixSocketKey> {
    return this.call({
      type: KernelRequestType.CONNECT_PROCESS_SOCKET_PATH,
      ...params,
    }) as Promise<PosixSocketKey>
  }

  /** Map a router's pin table and drop sequence; resolves the number the sequence starts at. */
  registerPinTable(
    tableId: number,
    sab: SharedArrayBuffer,
    drops: SharedArrayBuffer,
  ): Promise<number> {
    return this.call({
      type: KernelRequestType.REGISTER_PIN_TABLE,
      tableId,
      sab,
      drops,
    }) as Promise<number>
  }

  unregisterPinTable(tableId: number): Promise<void> {
    return this.call({ type: KernelRequestType.UNREGISTER_PIN_TABLE, tableId }) as Promise<void>
  }
}
