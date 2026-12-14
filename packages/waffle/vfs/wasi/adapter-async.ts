import { EBADF, EINVAL } from "../../core/control/errno.js"
import { FilesystemError, type FileHandle, type FileStat } from "../../core/filesystem.js"
import { NodeKinds } from "../../core/node-kinds.js"
import { encodePathBytes } from "../../core/path-bytes.js"
import { VfsErrnoError } from "../errno.js"
import type { VfsGuestClient } from "../transport/guest-client.js"
import type { GuestOpenOptions } from "../transport/guest-client-encoding.js"
import { canonical, isLaneCloseError, wasiErrors } from "./adapter-helpers.js"
import { pathStatToFileStat, posixToWasiErrno } from "./errno-map.js"

export interface AsyncOpenAdapterHost {
  readonly client: VfsGuestClient
  registerOpen(fd: number, kind: FileStat["kind"]): FileHandle
}

/**
 * Open `path` asynchronously as the caller's own descriptor without blocking the page's main thread.
 */
export async function openHandleAsync(
  host: AsyncOpenAdapterHost,
  path: string,
  options: { readonly access: GuestOpenOptions["access"]; readonly directory?: boolean },
): Promise<FileHandle> {
  if (!canonical(path)) throw new FilesystemError(EINVAL, "Noncanonical pathname")
  const directory = options.directory === true
  const fd = await wasiErrors(
    host.client.open(encodePathBytes(path), { access: options.access, directory }),
  )
  const kind = directory ? NodeKinds.DIRECTORY : await openedHandleKind(host.client, fd)
  return host.registerOpen(fd, kind)
}

async function openedHandleKind(client: VfsGuestClient, fd: number): Promise<FileStat["kind"]> {
  try {
    return pathStatToFileStat(await wasiErrors(client.fstat(fd))).kind
  } catch (err) {
    // The stat's failure is the one to report; the descriptor is closed either way it can be.
    await client.closeFd(fd).catch(() => undefined)
    throw err
  }
}

export async function closeFreedSlotAsync(
  client: VfsGuestClient,
  fd: number,
  incarnation: number,
): Promise<void> {
  try {
    await client.closeFd(fd, incarnation)
  } catch (err) {
    if (!isLaneCloseError(err)) throw err
  }
}

function requireAsyncFd(requireOpenFd: (handle: FileHandle) => number | null, handle: FileHandle) {
  const fd = requireOpenFd(handle)
  if (fd === null) throw new FilesystemError(EBADF, "Invalid file handle")
  return fd
}

export async function statHandleAsync(
  client: VfsGuestClient,
  requireOpenFd: (handle: FileHandle) => number | null,
  handle: FileHandle,
): Promise<FileStat> {
  const fd = requireAsyncFd(requireOpenFd, handle)
  return pathStatToFileStat(await client.fstat(fd))
}

export async function readHandleAsync(
  client: VfsGuestClient,
  requireOpenFd: (handle: FileHandle) => number | null,
  handle: FileHandle,
  count: number,
  offset?: number,
): Promise<Uint8Array> {
  const fd = requireAsyncFd(requireOpenFd, handle)
  const buf = new Uint8Array(Math.max(0, count))
  const n = await client.readv(fd, [buf], offset !== undefined ? BigInt(offset) : undefined)
  return n === buf.byteLength ? buf : buf.subarray(0, n)
}

export async function writeHandleAsync(
  client: VfsGuestClient,
  requireOpenFd: (handle: FileHandle) => number | null,
  handle: FileHandle,
  bytes: Uint8Array,
  offset?: number,
): Promise<number> {
  const fd = requireAsyncFd(requireOpenFd, handle)
  return client.writev(fd, [bytes], offset !== undefined ? BigInt(offset) : undefined)
}

export async function seekHandleAsync(
  client: VfsGuestClient,
  requireOpenFd: (handle: FileHandle) => number | null,
  handle: FileHandle,
  offset: bigint,
  whence: "set" | "current" | "end",
): Promise<bigint> {
  const fd = requireAsyncFd(requireOpenFd, handle)
  try {
    return await client.seek(fd, offset, whence)
  } catch (err) {
    if (err instanceof VfsErrnoError) throw new FilesystemError(posixToWasiErrno(err.errno))
    throw err
  }
}

export async function appendHandleAsync(
  client: VfsGuestClient,
  requireOpenFd: (handle: FileHandle) => number | null,
  handle: FileHandle,
  bytes: Uint8Array,
): Promise<{ readonly written: number; readonly offset: number }> {
  const fd = requireAsyncFd(requireOpenFd, handle)
  return client.appendFd(fd, bytes)
}
