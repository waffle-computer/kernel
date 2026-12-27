/** Copy only the requested rows, even when a mapped part ends in the middle of a pixel. */
import { Errno, VfsErrnoError } from "../../../../vfs/errno.ts"
import type { Layout, Rows } from "./layout.ts"

/** One owned reference. A visit lends a prefix of the range, starting at offset, until copy returns. */
export interface PixelFile {
  size(signal: AbortSignal): Promise<number>
  visit(
    offset: number,
    length: number,
    signal: AbortSignal,
    copy: (bytes: Uint8Array) => void,
  ): Promise<void>
  close(): Promise<void>
}

const STEP = 256 * 1024

function shortFile(): never {
  throw new VfsErrnoError(Errno.EINVAL, "Image extends beyond the file")
}

function sourceAt({ start, stride, rowBytes }: Rows, done: number): number {
  return start + Math.floor(done / rowBytes) * stride + (done % rowBytes)
}

/** The view starts at the next wanted byte. It can end in padding or cover several rows. */
function copyPart(rows: Rows, done: number, source: Uint8Array, out: Uint8Array): number {
  const { length, rowBytes, stride } = rows
  const gap = stride - rowBytes
  if (gap === 0) {
    out.set(source, done)
    return done + source.length
  }
  let at = 0
  while (at < source.length && done < length) {
    const left = rowBytes - (done % rowBytes)
    const take = Math.min(left, source.length - at)
    out.set(source.subarray(at, at + take), done)
    done += take
    at += take + gap
  }
  return done
}

async function copyRows(file: PixelFile, rows: Rows, out: Uint8Array, signal: AbortSignal) {
  const end = sourceAt(rows, rows.length - 1) + 1
  let done = 0
  const copy = (bytes: Uint8Array): void => {
    done = copyPart(rows, done, bytes, out)
  }
  while (done < rows.length) {
    signal.throwIfAborted()
    const before = done
    const offset = sourceAt(rows, before)
    await file.visit(offset, Math.min(STEP, end - offset), signal, copy)
    if (before === done) shortFile()
  }
}

export async function copyImage(
  file: PixelFile,
  { rows, end, length }: Layout,
  signal: AbortSignal,
): Promise<ArrayBuffer> {
  if ((await file.size(signal)) < end) shortFile()
  signal.throwIfAborted()
  const out = new Uint8Array(length)
  let at = 0
  for (const group of rows) {
    await copyRows(file, group, out.subarray(at, at + group.length), signal)
    at += group.length
  }
  // A shrink may have removed only pixels outside the damage.
  if (length && (await file.size(signal)) < end) shortFile()
  signal.throwIfAborted()
  return out.buffer
}
