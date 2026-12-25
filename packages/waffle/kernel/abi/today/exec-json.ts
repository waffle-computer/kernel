/**
 * The request of the released programs: `runtime_proc.exec` and `spawn` get JSON there, as docs/host-abi.md has it.
 * It can go once every program is linked with a libc that hands over the record of `exec-request.ts`.
 */
import {
  type ExecRequest,
  type FileAction,
  FileActionKind,
  type SpawnRequest,
  type StringBlock,
} from "../calls.ts"
import { isRecord, MAX_STRINGS, readExec, readSpawn } from "../exec-request.ts"
import {
  byteString,
  E2BIG,
  EFAULT,
  EINVAL,
  ENOENT,
  type GuestMemory,
  writeByteString,
} from "../wire.ts"

/** Above every descriptor a program can have when it starts another: file actions go through these numbers. */
const SPARE_FD = 40
const LAST_FD = 64

/** The names libc gives to file actions. */
const WireKind = {
  OPEN: "open",
  CLOSE: "close",
  DUP2: "dup2",
  CHDIR: "chdir",
  FCHDIR: "fchdir",
  CLOSEFROM: "closefrom",
} as const
/** One file action as libc writes it. */
type WireAction =
  | {
      readonly kind: typeof WireKind.OPEN
      readonly fd: number
      readonly path: string
      readonly oflags: number
      readonly mode: number
    }
  | { readonly kind: typeof WireKind.CLOSE; readonly fd: number }
  | { readonly kind: typeof WireKind.DUP2; readonly oldFd: number; readonly newFd: number }
  | { readonly kind: typeof WireKind.CHDIR; readonly path: string }
  | { readonly kind: typeof WireKind.FCHDIR; readonly fd: number }
  | { readonly kind: typeof WireKind.CLOSEFROM; readonly lowFd: number }
interface Binding {
  readonly child: number
  readonly parent: number
}
interface Wire {
  readonly executable: string
  readonly argv: readonly string[]
  readonly env: Readonly<Record<string, string>>
  /** Where the child begins. Only a request with `exactDescriptors` can do without it. */
  readonly cwd?: string
  /** The child gets what the caller has. Without it, only what `fds` names. */
  readonly exactDescriptors?: boolean
  readonly fds?: readonly Binding[]
  readonly searchPath?: string
  readonly fileActions?: readonly WireAction[]
  readonly signalMask?: string
  readonly signalDefault?: string
}

/** What libc writes for a full request: each byte of a string may take six characters. */
const MAX_JSON = MAX_STRINGS * 6
const MAX_BYTE = 0xff
type Check = (value: unknown) => boolean
/** A byte per character, and no NUL. An escape could name others, `\u012f` for one, whose low byte is a slash. */
function isText(value: unknown): boolean {
  if (typeof value !== "string") return false
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code === 0 || code > MAX_BYTE) return false
  }
  return true
}
const isInt: Check = (value) => Number.isInteger(value) && ((value as number) | 0) === value
const isSet: Check = (value) =>
  value === undefined || (typeof value === "string" && /^\d{1,20}$/.test(value))
const isListOf =
  (check: Check, most = Infinity): Check =>
  (value) =>
    Array.isArray(value) && value.length <= most && value.every(check)
const isRecordOf =
  (check: Check): Check =>
  (value) =>
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.entries(value).every((entry) => entry.every(check))
const has =
  (fields: Readonly<Record<string, Check>>): Check =>
  (value) =>
    typeof value === "object" &&
    value !== null &&
    Object.entries(fields).every(([name, check]) => check((value as Record<string, unknown>)[name]))
const maybe =
  (check: Check): Check =>
  (value) =>
    value === undefined || check(value)
const ACTIONS: ReadonlyMap<unknown, Check> = new Map([
  [WireKind.OPEN, has({ fd: isInt, path: isText, oflags: isInt, mode: isInt })],
  [WireKind.CLOSE, has({ fd: isInt })],
  [WireKind.DUP2, has({ oldFd: isInt, newFd: isInt })],
  [WireKind.CHDIR, has({ path: isText })],
  [WireKind.FCHDIR, has({ fd: isInt })],
  [WireKind.CLOSEFROM, has({ lowFd: isInt })],
])
const isAction: Check = (value) => ACTIONS.get((value as WireAction | null)?.kind)?.(value) ?? false
const isWire = has({
  executable: isText,
  argv: isListOf(isText),
  env: isRecordOf(isText),
  cwd: maybe(isText),
  fds: maybe(isListOf(has({ child: isInt, parent: isInt }), LAST_FD - SPARE_FD)),
  searchPath: maybe(isText),
  fileActions: maybe(isListOf(isAction)),
  signalMask: isSet,
  signalDefault: isSet,
})

/**
 * Strings come out with one character per byte, like all names in the kernel: the text is read that way. The rest of the
 * kernel relies on the types, so a program that writes something else gets EINVAL here.
 */
function parse(guest: GuestMemory, at: number, size: number): Wire | number {
  if (size > MAX_JSON) return -E2BIG
  const json = guest.take(at, size)
  if (!json) return -EFAULT
  try {
    const wire: unknown = JSON.parse(byteString(new Uint8Array(json.buffer), 0, size))
    return isWire(wire) ? (wire as Wire) : -EINVAL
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

function readExecJson(guest: GuestMemory, at: number, size: number): ExecRequest | number {
  const wire = parse(guest, at, size)
  if (typeof wire === "number") return wire
  return wire.executable === "" ? -ENOENT : execOf(wire)
}
function readSpawnJson(
  guest: GuestMemory,
  at: number,
  size: number,
  isPreopen: (fd: number) => boolean,
): SpawnRequest | number {
  const wire = parse(guest, at, size)
  if (typeof wire === "number") return wire
  if (wire.executable === "") return -ENOENT
  if (!wire.exactDescriptors && wire.cwd === undefined) return -EINVAL
  const { fds = [], fileActions = [], searchPath, signalMask, signalDefault = "0" } = wire
  const bound: FileAction[] = wire.exactDescriptors
    ? []
    : [{ kind: FileActionKind.CHDIR, path: wire.cwd } as FileAction].concat(bind(fds, isPreopen))
  return {
    ...execOf(wire),
    search: searchPath,
    fileActions: bound.concat(fileActions.map(actionOf)),
    signalMask: signalMask === undefined ? undefined : BigInt.asUintN(64, BigInt(signalMask)),
    signalDefault: BigInt.asUintN(64, BigInt(signalDefault)),
    // That libc refuses both.
    beginsSession: false,
    group: undefined,
  }
}
/** Exactly the descriptors of `fds`. All are copied out of the way first, because they may trade places. */
function bind(fds: readonly Binding[], isPreopen: (fd: number) => boolean): FileAction[] {
  const actions: FileAction[] = []
  for (const [i, { parent }] of fds.entries())
    actions.push({ kind: FileActionKind.DUP2, source: parent, fd: SPARE_FD + i })
  for (const [i, { child }] of fds.entries())
    actions.push({ kind: FileActionKind.DUP2, source: SPARE_FD + i, fd: child })
  const kept = new Set(fds.map(({ child }) => child))
  for (let fd = 0; fd < LAST_FD; fd++) {
    if (!kept.has(fd) && !isPreopen(fd)) actions.push({ kind: FileActionKind.CLOSE, fd })
  }
  return actions
}
function actionOf(action: WireAction): FileAction {
  switch (action.kind) {
    case WireKind.OPEN:
      return {
        kind: FileActionKind.OPEN,
        fd: action.fd,
        path: action.path,
        oflags: action.oflags,
        mode: action.mode,
      }
    case WireKind.CLOSE:
      return { kind: FileActionKind.CLOSE, fd: action.fd }
    case WireKind.DUP2:
      return { kind: FileActionKind.DUP2, source: action.oldFd, fd: action.newFd }
    case WireKind.CHDIR:
      return { kind: FileActionKind.CHDIR, path: action.path }
    case WireKind.FCHDIR:
      return { kind: FileActionKind.FCHDIR, fd: action.fd }
    case WireKind.CLOSEFROM:
      return { kind: FileActionKind.CLOSEFROM, fd: action.lowFd }
  }
}

export function readAnyExec(guest: GuestMemory, at: number, size: number): ExecRequest | number {
  return isRecord(size) ? readExec(guest, at, size) : readExecJson(guest, at, size)
}
/** `isPreopen` says which descriptors every program starts with, whatever its parent names. */
export function readAnySpawn(
  guest: GuestMemory,
  at: number,
  size: number,
  isPreopen: (fd: number) => boolean,
): SpawnRequest | number {
  return isRecord(size) ? readSpawn(guest, at, size) : readSpawnJson(guest, at, size, isPreopen)
}
