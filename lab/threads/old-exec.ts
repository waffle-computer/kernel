/**
 * How programs built with the released libc hand over `execve` and `posix_spawn`: as a JSON text. `lab/abi` reads a
 * record of pointers, which a newer libc writes. This file goes when all programs are built with that one.
 */
import { type ExecRequest, type FileAction, FileActionKind, type SpawnRequest, type StringBlock } from "../abi/calls.ts"
import { EFAULT, EINVAL, type Guest, writeByteString } from "../abi/wire.ts"

interface OldRequest {
  readonly executable: string
  readonly argv: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly searchPath?: string
  readonly fileActions?: readonly OldAction[]
  readonly signalMask?: string
  readonly signalDefault?: string
}
interface OldAction {
  readonly kind: keyof typeof KINDS
  readonly fd: number
  readonly lowFd: number
  readonly oldFd: number
  readonly newFd: number
  readonly path: string
  readonly oflags: number
  readonly mode: number
}
const KINDS = {
  open: FileActionKind.OPEN, close: FileActionKind.CLOSE, dup2: FileActionKind.DUP2, chdir: FileActionKind.CHDIR, fchdir: FileActionKind.FCHDIR, closefrom: FileActionKind.CLOSEFROM,
} as const
/** A record has 12 or 28 bytes, and the shortest text more than that. */
const LONGEST_RECORD = 28
const utf8 = new TextDecoder("utf-8", { fatal: true })
const encoder = new TextEncoder()

export const isOld = (size: number): boolean => size > LONGEST_RECORD

/** The kernel has paths as strings with one character per byte. */
function bytesOf(text: string): string {
  let bytes = ""
  for (const byte of encoder.encode(text)) bytes += String.fromCharCode(byte)
  return bytes
}
function block(strings: readonly string[]): StringBlock {
  const text = strings.map((string) => `${bytesOf(string)}\0`).join("")
  const bytes = new Uint8Array(text.length)
  writeByteString(text, bytes, 0)
  return { bytes, count: strings.length }
}
function actionOf(old: OldAction): FileAction {
  const kind = KINDS[old.kind]
  switch (kind) {
    case FileActionKind.OPEN:
      return { kind, fd: old.fd, path: bytesOf(old.path), oflags: old.oflags | 0, mode: old.mode }
    case FileActionKind.CHDIR:
      return { kind, path: bytesOf(old.path) }
    case FileActionKind.DUP2:
      return { kind, fd: old.newFd, source: old.oldFd }
    case FileActionKind.CLOSEFROM:
      return { kind, fd: old.lowFd }
    default:
      return { kind, fd: old.fd }
  }
}
export function readOld(guest: Guest, at: number, size: number): (ExecRequest & SpawnRequest) | number {
  if (!guest.holds(at, size)) return -EFAULT
  let old: OldRequest
  try {
    old = JSON.parse(utf8.decode(guest.bytes.slice(at, at + size))) as OldRequest
  } catch {
    return -EINVAL
  }
  return {
    executable: bytesOf(old.executable),
    argv: block(old.argv),
    environ: block(Object.entries(old.env).map(([name, value]) => `${name}=${value}`)),
    search: old.searchPath === undefined ? undefined : bytesOf(old.searchPath),
    fileActions: (old.fileActions ?? []).map(actionOf),
    signalMask: old.signalMask === undefined ? undefined : BigInt(old.signalMask),
    signalDefault: BigInt(old.signalDefault ?? 0),
  }
}
