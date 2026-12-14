import { NodeKinds } from "../../core/node-kinds.js"
import { OpenAccess } from "../../core/open-access.js"
import { encodeBytePath } from "../bytes.js"
import type { VfsEngine } from "../engine.js"
import { Errno, VfsErrnoError } from "../errno.js"
import { FD_RIGHT_READ, type FsContextTable } from "../kernel/index.js"
import { OfdResourceKind } from "../kernel/ofd.js"
import type { VfsOpenFile } from "../ofd.js"
import type { PinnedSharedMapping, SharedMappingManager } from "./mappings.js"
import type { TmpfsDriver } from "../tmpfs.js"
import { MAX_FILE_SIZE, ROOT_CALLER, type CallerContext, type ContextKey } from "../types.js"

const MAX_DIMENSION = 0x7fff_ffff
const MAX_READ_RECTS = 1024
/** Hard ceiling on a single `readRects` output buffer (64 MiB). */
export const MAX_READ_RECTS_OUTPUT_BYTES = 64 * 1024 * 1024

/** One pixel/cell rectangle within a 2D image laid out in a file. */
export interface ReadRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/** Generic file-scoped damaged-rectangle read request (Wayland-agnostic). */
export interface ReadRectsRequest {
  readonly handle: number
  readonly offset: number | bigint
  readonly width: number
  readonly height: number
  readonly stride: number
  readonly bytesPerPixel: number
  readonly rects: readonly ReadRect[]
}

interface ValidatedReadRects {
  readonly handle: number
  readonly offset: bigint
  readonly width: number
  readonly height: number
  readonly stride: number
  readonly bytesPerPixel: number
  readonly imageEnd: bigint
  readonly totalOutputBytes: number
  readonly rects: readonly ReadRect[]
}

/** Retained read-only `VfsOpenFile` handles backing file-scoped `readRects` reads. */
export class ReadFileHandleTable {
  private readonly handles = new Map<number, VfsOpenFile>()
  private nextHandle = 1

  /** Open a regular file at `path` for read-only `readRects` access. */
  async openPath(
    engine: VfsEngine,
    path: string,
    caller: CallerContext = ROOT_CALLER,
  ): Promise<number> {
    const file = await engine.openPath(encodeBytePath(path), { access: OpenAccess.READ }, caller)
    try {
      const stat = await file.stat()
      if (stat.kind !== NodeKinds.FILE) {
        throw new VfsErrnoError(Errno.EINVAL, "readRects handle requires a regular file")
      }
      return this.register(file)
    } catch (error) {
      await file.close({ skipPosixRelease: true }).catch(() => {})
      throw error
    }
  }

  /**
   * Retain an independent read-only duplicate of an open VFS file descriptor held by `contextKey`
   * (keeping storage alive even after the sender closes/unlinks its descriptor or exits).
   */
  async retainProcessFd(
    processTable: FsContextTable,
    contextKey: ContextKey,
    fd: number,
  ): Promise<number> {
    const proc = processTable.requireProcess(contextKey)
    const entry = proc.fds.require(fd, FD_RIGHT_READ)
    if (entry.ofd.resource.kind !== OfdResourceKind.VFS) {
      throw new VfsErrnoError(Errno.EINVAL, "Descriptor is not a VFS file")
    }
    const source = entry.ofd.resource.file
    const stat = await source.stat()
    if (stat.kind !== NodeKinds.FILE) {
      throw new VfsErrnoError(Errno.EINVAL, "readRects handle requires a regular file")
    }
    const retained = await source.duplicate(ROOT_CALLER)
    return this.register(retained)
  }

  require(handle: number): VfsOpenFile {
    if (!Number.isSafeInteger(handle) || handle <= 0) {
      throw new VfsErrnoError(Errno.EBADF, "Invalid read file handle")
    }
    const file = this.handles.get(handle)
    if (!file) throw new VfsErrnoError(Errno.EBADF, `Unknown read file handle ${handle}`)
    return file
  }

  async close(handle: number): Promise<void> {
    const file = this.handles.get(handle)
    if (!file) return
    this.handles.delete(handle)
    await file.close({ skipPosixRelease: true })
  }

  async closeAll(): Promise<void> {
    const all = Array.from(this.handles.values())
    this.handles.clear()
    for (const file of all) {
      await file.close({ skipPosixRelease: true }).catch(() => {})
    }
  }

  private register(file: VfsOpenFile): number {
    const id = this.nextHandle++
    this.handles.set(id, file)
    return id
  }
}

/**
 * Validate `req` with overflow-safe BigInt arithmetic, pin any active `MAP_SHARED` extent on the
 * target inode, verify live file size, copy tightly packed damaged rows into ONE transferable
 * `ArrayBuffer`, and release the pin before returning.
 */
export async function executeReadRects(
  engine: VfsEngine,
  sharedMappings: SharedMappingManager,
  handleTable: ReadFileHandleTable,
  req: ReadRectsRequest,
): Promise<ArrayBuffer> {
  const valid = validateReadRectsRequest(req)
  const file = handleTable.require(valid.handle)
  const tmpfs = engine.resolveTmpfsDriver(file.mountId)
  if (tmpfs) return readRectsTmpfs(tmpfs, sharedMappings, file, valid)
  return readRectsFile(file, valid)
}

async function readRectsTmpfs(
  driver: TmpfsDriver,
  sharedMappings: SharedMappingManager,
  file: VfsOpenFile,
  req: ValidatedReadRects,
): Promise<ArrayBuffer> {
  const pin = await sharedMappings.pinForRead(driver, file.inode)
  try {
    const stat = await driver.getattr(ROOT_CALLER, file.inode)
    if (stat.kind !== NodeKinds.FILE) {
      throw new VfsErrnoError(Errno.EINVAL, "readRects requires a regular file")
    }
    if (req.imageEnd > stat.size) {
      throw new VfsErrnoError(Errno.EINVAL, "readRects extent exceeds file size")
    }
    if (req.totalOutputBytes === 0) return new ArrayBuffer(0)
    const buffer = new ArrayBuffer(req.totalOutputBytes)
    const out = new Uint8Array(buffer)
    await copyRectsFromTmpfs(driver, file.inode, pin, req, out)
    return buffer
  } finally {
    pin?.release()
  }
}

async function copyRectsFromTmpfs(
  driver: TmpfsDriver,
  inode: bigint,
  pin: PinnedSharedMapping | undefined,
  req: ValidatedReadRects,
  out: Uint8Array,
): Promise<void> {
  const strideBig = BigInt(req.stride)
  const bppBig = BigInt(req.bytesPerPixel)
  const mappedLen = pin ? BigInt(pin.length) : 0n
  let dstOffset = 0
  for (const rect of req.rects) {
    if (rect.width === 0 || rect.height === 0) continue
    const rowBytes = rect.width * req.bytesPerPixel
    const xBytes = BigInt(rect.x) * bppBig
    for (let row = 0; row < rect.height; row++) {
      const srcOffset = req.offset + BigInt(rect.y + row) * strideBig + xBytes
      const dst = out.subarray(dstOffset, dstOffset + rowBytes)
      await copySingleTmpfsRow(driver, inode, pin, mappedLen, srcOffset, dst)
      dstOffset += rowBytes
    }
  }
}

async function copySingleTmpfsRow(
  driver: TmpfsDriver,
  inode: bigint,
  pin: PinnedSharedMapping | undefined,
  mappedLen: bigint,
  srcOffset: bigint,
  dst: Uint8Array,
): Promise<void> {
  const rowBytes = dst.byteLength
  let copied = 0
  if (pin && srcOffset < mappedLen) {
    const avail = mappedLen - srcOffset
    copied = avail < BigInt(rowBytes) ? Number(avail) : rowBytes
    pin.readBytes(Number(srcOffset), dst, copied)
  }
  if (copied === rowBytes) return
  const tail = dst.subarray(copied)
  const got = await driver.readRange(ROOT_CALLER, inode, srcOffset + BigInt(copied), tail)
  if (got !== tail.byteLength) {
    throw new VfsErrnoError(Errno.EIO, "Short read during readRects")
  }
}

async function readRectsFile(file: VfsOpenFile, req: ValidatedReadRects): Promise<ArrayBuffer> {
  const stat = await file.stat()
  if (stat.kind !== NodeKinds.FILE) {
    throw new VfsErrnoError(Errno.EINVAL, "readRects requires a regular file")
  }
  if (req.imageEnd > stat.size) {
    throw new VfsErrnoError(Errno.EINVAL, "readRects extent exceeds file size")
  }
  if (req.totalOutputBytes === 0) return new ArrayBuffer(0)
  const buffer = new ArrayBuffer(req.totalOutputBytes)
  const out = new Uint8Array(buffer)
  const strideBig = BigInt(req.stride)
  const bppBig = BigInt(req.bytesPerPixel)
  let dstOffset = 0
  for (const rect of req.rects) {
    if (rect.width === 0 || rect.height === 0) continue
    const rowBytes = rect.width * req.bytesPerPixel
    const xBytes = BigInt(rect.x) * bppBig
    for (let row = 0; row < rect.height; row++) {
      const srcOffset = req.offset + BigInt(rect.y + row) * strideBig + xBytes
      const got = await file.read(out.subarray(dstOffset, dstOffset + rowBytes), {
        offset: srcOffset,
      })
      if (got !== rowBytes) {
        throw new VfsErrnoError(Errno.EINVAL, "readRects extent exceeds file size")
      }
      dstOffset += rowBytes
    }
  }
  return buffer
}

export function validateReadRectsRequest(req: ReadRectsRequest): ValidatedReadRects {
  if (!req || typeof req !== "object") {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid readRects request")
  }
  const offset = parseNonNegativeBigInt(req.offset, "offset")
  const width = requirePositiveInt(req.width, "width")
  const height = requirePositiveInt(req.height, "height")
  const stride = requirePositiveInt(req.stride, "stride")
  const bytesPerPixel = requirePositiveInt(req.bytesPerPixel, "bytesPerPixel")
  const rowBytes = BigInt(width) * BigInt(bytesPerPixel)
  if (BigInt(stride) < rowBytes) {
    throw new VfsErrnoError(Errno.EINVAL, "readRects stride is smaller than width * bytesPerPixel")
  }
  const imageSpan = BigInt(height - 1) * BigInt(stride) + rowBytes
  const imageEnd = offset + imageSpan
  if (imageEnd > MAX_FILE_SIZE) {
    throw new VfsErrnoError(Errno.EINVAL, "readRects image extent overflows maximum file size")
  }
  if (!Array.isArray(req.rects) || req.rects.length > MAX_READ_RECTS) {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid readRects rectangle list")
  }
  const { rects, totalOutputBytes } = validateRectList(req.rects, width, height, bytesPerPixel)
  return {
    handle: req.handle,
    offset,
    width,
    height,
    stride,
    bytesPerPixel,
    imageEnd,
    totalOutputBytes,
    rects,
  }
}

function validateRectList(
  rawRects: readonly ReadRect[],
  width: number,
  height: number,
  bytesPerPixel: number,
): { readonly rects: readonly ReadRect[]; readonly totalOutputBytes: number } {
  const bppBig = BigInt(bytesPerPixel)
  const maxOutBig = BigInt(MAX_READ_RECTS_OUTPUT_BYTES)
  let totalBytes = 0n
  const rects: ReadRect[] = []
  for (const rect of rawRects) {
    if (!rect || typeof rect !== "object") {
      throw new VfsErrnoError(Errno.EINVAL, "Invalid readRects rectangle")
    }
    const x = requireNonNegativeInt(rect.x, "rect.x")
    const y = requireNonNegativeInt(rect.y, "rect.y")
    const rw = requireNonNegativeInt(rect.width, "rect.width")
    const rh = requireNonNegativeInt(rect.height, "rect.height")
    if (BigInt(x) + BigInt(rw) > BigInt(width) || BigInt(y) + BigInt(rh) > BigInt(height)) {
      throw new VfsErrnoError(Errno.EINVAL, "readRects rectangle exceeds image dimensions")
    }
    totalBytes += BigInt(rw) * BigInt(rh) * bppBig
    if (totalBytes > maxOutBig) {
      throw new VfsErrnoError(Errno.ERANGE, "readRects total output exceeds limit")
    }
    rects.push({ x, y, width: rw, height: rh })
  }
  return { rects, totalOutputBytes: Number(totalBytes) }
}

function parseNonNegativeBigInt(value: number | bigint, label: string): bigint {
  if (typeof value === "bigint") {
    if (value < 0n || value > MAX_FILE_SIZE) {
      throw new VfsErrnoError(Errno.EINVAL, `Invalid readRects ${label}`)
    }
    return value
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new VfsErrnoError(Errno.EINVAL, `Invalid readRects ${label}`)
  }
  return BigInt(value)
}

function requirePositiveInt(value: number, label: string): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value <= 0 ||
    value > MAX_DIMENSION
  ) {
    throw new VfsErrnoError(Errno.EINVAL, `Invalid readRects ${label}`)
  }
  return value
}

function requireNonNegativeInt(value: number, label: string): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > MAX_DIMENSION
  ) {
    throw new VfsErrnoError(Errno.EINVAL, `Invalid readRects ${label}`)
  }
  return value
}
