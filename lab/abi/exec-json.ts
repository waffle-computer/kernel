/**
 * The request of the released programs: `runtime_proc.exec` and `spawn` get JSON there, as docs/host-abi.md has it.
 * It can go once every program is linked with a libc that hands over the record of `exec-request.ts`.
 */
import { type ExecRequest, type FileAction, FileActionKind, type SpawnRequest, type StringBlock } from "./calls.ts"
import { isRecord, readExec, readSpawn } from "./exec-request.ts"
import { byteString, EFAULT, EINVAL, ENOENT, type Guest, writeByteString } from "./wire.ts"

/** Above every descriptor a program can have when it starts another: file actions go through these numbers. */
const SPARE_FD = 40
const LAST_FD = 64

/** One file action as libc writes it. */
type WireAction =
  | { readonly kind: "open"; readonly fd: number; readonly path: string; readonly oflags: number; readonly mode: number }
  | { readonly kind: "close"; readonly fd: number }
  | { readonly kind: "dup2"; readonly oldFd: number; readonly newFd: number }
  | { readonly kind: "chdir"; readonly path: string }
  | { readonly kind: "fchdir"; readonly fd: number }
  | { readonly kind: "closefrom"; readonly lowFd: number }
interface Binding { readonly child: number; readonly parent: number }
interface Wire {
  readonly executable: string
  readonly argv: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly cwd: string
  /** The child gets what the caller has. Without it, only what `fds` names. */
  readonly exactDescriptors?: boolean
  readonly fds?: readonly Binding[]
  readonly searchPath?: string
  readonly fileActions?: readonly WireAction[]
  readonly signalMask?: string
  readonly signalDefault?: string
}

/** Strings come out with one character per byte, like all names in the kernel: the text is read that way. */
function parse(guest: Guest, at: number, size: number): Wire | number {
  if (!guest.holds(at, size)) return -EFAULT
  try {
    return JSON.parse(byteString(guest.bytes, at, size)) as Wire
  } catch {
    return -EINVAL
  }
}
function blockOf(strings: readonly string[]): StringBlock {
  const bytes = new Uint8Array(strings.reduce((sum, { length }) => sum + length + 1, 0))
  let at = 0
  for (const string of strings) {
    writeByteString(string, bytes, at)
    at += string.length + 1
  }
  return { bytes, count: strings.length }
}
const execOf = ({ executable, argv, env }: Wire): ExecRequest => ({
  executable,
  argv: blockOf(argv),
  environ: blockOf(Object.entries(env).map(([name, value]) => `${name}=${value}`)),
})

function readExecJson(guest: Guest, at: number, size: number): ExecRequest | number {
  const wire = parse(guest, at, size)
  if (typeof wire === "number") return wire
  return wire.executable === "" ? -ENOENT : execOf(wire)
}
function readSpawnJson(guest: Guest, at: number, size: number, isPreopen: (fd: number) => boolean): SpawnRequest | number {
  const wire = parse(guest, at, size)
  if (typeof wire === "number") return wire
  if (wire.executable === "") return -ENOENT
  const { fds = [], fileActions = [], searchPath, signalMask, signalDefault = "0" } = wire
  const bound: FileAction[] = wire.exactDescriptors ? [] : [{ kind: FileActionKind.CHDIR, path: wire.cwd } as FileAction].concat(bind(fds, isPreopen))
  return {
    ...execOf(wire),
    search: searchPath,
    fileActions: bound.concat(fileActions.map(actionOf)),
    signalMask: signalMask === undefined ? undefined : BigInt(signalMask),
    signalDefault: BigInt(signalDefault),
  }
}
/** Exactly the descriptors of `fds`. All are copied out of the way first, because they may trade places. */
function bind(fds: readonly Binding[], isPreopen: (fd: number) => boolean): FileAction[] {
  const actions: FileAction[] = []
  for (const [i, { parent }] of fds.entries()) actions.push({ kind: FileActionKind.DUP2, source: parent, fd: SPARE_FD + i })
  for (const [i, { child }] of fds.entries()) actions.push({ kind: FileActionKind.DUP2, source: SPARE_FD + i, fd: child })
  const kept = new Set(fds.map(({ child }) => child))
  for (let fd = 0; fd < LAST_FD; fd++) {
    if (!kept.has(fd) && !isPreopen(fd)) actions.push({ kind: FileActionKind.CLOSE, fd })
  }
  return actions
}
function actionOf(action: WireAction): FileAction {
  switch (action.kind) {
    case "open":
      return { kind: FileActionKind.OPEN, fd: action.fd, path: action.path, oflags: action.oflags, mode: action.mode }
    case "close":
      return { kind: FileActionKind.CLOSE, fd: action.fd }
    case "dup2":
      return { kind: FileActionKind.DUP2, source: action.oldFd, fd: action.newFd }
    case "chdir":
      return { kind: FileActionKind.CHDIR, path: action.path }
    case "fchdir":
      return { kind: FileActionKind.FCHDIR, fd: action.fd }
    case "closefrom":
      return { kind: FileActionKind.CLOSEFROM, fd: action.lowFd }
  }
}

export function readAnyExec(guest: Guest, at: number, size: number): ExecRequest | number {
  return isRecord(size) ? readExec(guest, at, size) : readExecJson(guest, at, size)
}
/** `isPreopen` says which descriptors every program starts with, whatever its parent names. */
export function readAnySpawn(guest: Guest, at: number, size: number, isPreopen: (fd: number) => boolean): SpawnRequest | number {
  return isRecord(size) ? readSpawn(guest, at, size) : readSpawnJson(guest, at, size, isPreopen)
}
