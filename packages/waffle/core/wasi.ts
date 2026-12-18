import { isInstance, workerWrites } from "../proc/intrinsics/core.js"
import { liveStreamFlags, setFdFlags, writeFdstat } from "./wasi/fdstat.js"
import {
  CWD_ROUTE_IMPORT,
  WASM_FATAL_IMPORT,
  WasmForkImport,
  WasmImportModule,
  WasmJsKind,
  WasmWaitImport,
} from "../memory/wasm-format.js"
import { descriptorEndpointInode, isCharacterDevice } from "./descriptor-binding.js"
import { VirtualWhence } from "./virtual-cursor.js"
import { SeekWhence } from "./seek-whence.js"
import {
  isOpenedDescriptor,
  openedDescriptor,
  withDescriptor,
  type OpenedDescriptor,
  type OpenedResource,
} from "./wasi/descriptor-call.js"
import { withPipeHeld } from "./wasi/pipe-hold.js"
import { FIRST_PREOPEN_FD } from "./fd-numbering.js"
import {
  RIGHTS_ALL,
  RIGHTS_NONE,
  RIGHT_FD_DATASYNC,
  RIGHT_FD_READ,
  RIGHT_FD_SEEK,
  RIGHT_FD_FDSTAT_SET_FLAGS,
  RIGHT_FD_SYNC,
  RIGHT_FD_TELL,
  RIGHT_FD_WRITE,
  RIGHT_FD_ADVISE,
  RIGHT_FD_ALLOCATE,
  RIGHT_PATH_CREATE_DIRECTORY,
  RIGHT_PATH_CREATE_FILE,
  RIGHT_PATH_LINK_SOURCE,
  RIGHT_PATH_LINK_TARGET,
  RIGHT_FD_READDIR,
  RIGHT_PATH_READLINK,
  RIGHT_PATH_SYMLINK,
  RIGHT_PATH_RENAME_SOURCE,
  RIGHT_PATH_RENAME_TARGET,
  RIGHT_PATH_FILESTAT_GET,
  RIGHT_PATH_FILESTAT_SET_TIMES,
  RIGHT_FD_FILESTAT_GET,
  RIGHT_FD_FILESTAT_SET_SIZE,
  RIGHT_FD_FILESTAT_SET_TIMES,
  RIGHT_PATH_FILESTAT_SET_SIZE,
  RIGHT_PATH_REMOVE_DIRECTORY,
  RIGHT_PATH_UNLINK_FILE,
  RIGHT_SOCK_SHUTDOWN,
  RIGHT_SOCK_ACCEPT,
  RIGHT_FD_FILESTAT_SET_MODE,
  RIGHTS_SET_MODE,
} from "./rights.js"
import { controlLoad } from "./control/cells.js"
import { forgetHandlerError } from "./control/handler-error.js"
import { RestartClass, RestartError, runInterruptibleImport } from "./control/signal-restart.js"
import { FDFLAG_APPEND, FDFLAG_NONBLOCK } from "./fd-flags.js"
import { Riflags, Roflags } from "./sock-flags.js"
import { GuestExit } from "./control/guest-exit.js"
import { ExecutionUnwind } from "./unwind.js"
import { importFailureErrno } from "./wasi/import-failure.js"
import { releaseOriginOfd } from "./open-file.js"
// WASI preview1 adapter over filesystem handles and shared open descriptions.
// Runs synchronously in a guest worker; services supply blocking I/O and readiness.

import {
  DeviceNumber,
  FilesystemError,
  type FileHandle,
  type FileStat,
  type LockWaitControl,
  type ResolvedPath,
} from "./filesystem.js"
import { resolvePath } from "./embedder-paths.js"
import {
  DescriptorTable,
  OpenDescription,
  MAX_DESCRIPTOR,
  type Descriptor,
  type HoldWhile,
  type Resource,
  type Stream,
} from "./descriptors.js"
import { memoryViews } from "./memory-views.js"
import {
  DataViewFilestatWriter,
  PREVIEW1_FILESTAT,
  type FilestatRecord,
  type StreamIdentity,
} from "./wasi/filestat.js"
import { Fdstat, GuestPointer, Prestat, WasiSize } from "./wasi/layout.js"
import { checkedGuestIovecs, guestIovecs } from "./wasi/iovecs.js"
import { truncatePathIn } from "./wasi/truncate.js"
import { nullDeviceNode, pathStatAnswer } from "./wasi/path-filestat.js"
import { type GuestWatchReadiness } from "./guest-watch.js"
import { isCanonicalPath, pathByteLength, writePathBytes } from "./path-bytes.js"
import { DeviceEndpoint } from "./slot-kind.js"
import { SyntheticName } from "./synthetic-names.js"
import {
  createNullDevice,
  readVirtualFileBytes,
  seekVirtualFile,
  tellVirtualFile,
} from "./devices.js"
import { syntheticFileStat, validateMachineId } from "./synthetic-files.js"
import {
  EACCES,
  EBADF,
  EFAULT,
  EFBIG,
  EINTR,
  EINVAL,
  EISDIR,
  ENOENT,
  ENOSYS,
  ENOTCAPABLE,
  ENOTDIR,
  ENOTSOCK,
  ENOTSUP,
  EPIPE,
  ESPIPE,
  FT_CHAR,
  FT_DIR,
  FT_FILE,
  FT_SOCKET,
  FT_UNKNOWN,
  RIGHTS_TTY,
  SUCCESS,
  WASI_AT_FDCWD,
  encoder,
  followsFinal,
  getRandomValues,
  isSupportedClock,
  isSupportedFileSize,
  lookupFlags,
  nowNs,
  requestedTimes,
  wasiReadPathname,
  readPathOperand,
  wasiRooted,
  wasiWriteResult,
  FinalLookup,
  type TtyDevices,
  type WasiOptions,
  type WasiState,
} from "./wasi/constants.js"
import {
  fdFlock,
  fdLock,
  pollOneoff,
  releasePosixHandle,
  watchNext,
  watchOpen,
  watchRead,
  watchTable,
  wasiWaitControl,
} from "./wasi/poll-locks.js"
import {
  createTarget,
  pathOpen,
  pathOpenCooperative,
  pathPermissions,
  pathProbe,
  pathRealpath,
  pathSetMode,
  setTerminalMode,
  reopenAlias,
  reopenFd,
  resolvePathDir,
  withPathDir,
  type PathDir,
} from "./wasi/paths.js"
import { NodeKinds, PathTarget } from "./node-kinds.js"

export type { WasiOptions } from "./wasi/constants.js"

function isNullDevice(resource: Resource): boolean {
  return resource.kind === NodeKinds.DEVICE && resource.device === SyntheticName.NULL
}

function hasNonEmptyChunks(chunks: readonly Uint8Array[]): boolean {
  for (let i = 0; i < chunks.length; i++) {
    if (chunks[i]!.length > 0) return true
  }
  return false
}

const SEEK_WHENCE = [SeekWhence.Set, SeekWhence.Current, SeekWhence.End] as const
/** The host-call trampoline's `sock_send` payload is i32 words: the slot, then its arguments. */
const HOST_CALL_WORD_BYTES = 4

type FdWrite = (fd: number, iovs: number, count: number, nwritten: number) => number

/** One path an operation names: guest bytes beneath directory `fd`, which must hold `right`. */
interface PathOperand {
  readonly fd: number
  readonly ptr: number
  readonly len: number
  readonly right: bigint
  readonly final: FinalLookup
}

export class WasiExit extends ExecutionUnwind {
  constructor(public code: number) {
    super(`exit ${code}`)
  }
}

/** `runtime_fs` functions by import name. */
export type FilesystemImports = Record<string, (...args: never[]) => number>

export const resumeCommand = Symbol("resume a suspended command")

export class Wasi {
  /**
   * Host-ABI calls the guest makes through `sock_send` on HOST_CALL_FD (net/trampoline.ts,
   * installHostSlotsViaImport): `(slot, [a, b, c, d]) -> result`.
   */
  hostCall: ((slot: number, args: number[]) => number) | null = null
  readonly descriptors = new DescriptorTable()
  readonly state: WasiState
  private readonly filesystem: Readonly<FilesystemImports>
  private inImport = false
  private readonly exit = new GuestExit()
  /** How the guest's kernel waits end; the descriptor table takes it once the guest starts. */
  private readonly guestWait: LockWaitControl | undefined
  private importedMemory?: WebAssembly.Memory
  private boundMemory?: WebAssembly.Memory
  private hostWrite?: FdWrite
  private args: Uint8Array[]
  private env: Uint8Array[]
  private readStdin(iovecs: readonly Uint8Array[]): number {
    if (!this.opts.stdin) return 0
    const size = iovecs.reduce((n, chunk) => n + chunk.length, 0)
    if (size === 0) return 0
    const bytes = this.opts.stdin(size)
    if (typeof bytes === "number") return 0
    let at = 0
    for (const chunk of iovecs) {
      const n = Math.min(chunk.length, bytes.length - at)
      chunk.set(bytes.subarray(at, at + n))
      at += n
    }
    return at
  }

  private writeTerminal(which: 0 | 1 | 2, chunks: readonly Uint8Array[]): number {
    const total = chunks.reduce((n, chunk) => n + chunk.length, 0)
    const out = new Uint8Array(total)
    let at = 0
    for (const chunk of chunks) {
      out.set(chunk, at)
      at += chunk.length
    }
    if (total > 0) (which === 2 ? this.opts.stderr : this.opts.stdout)(out)
    return total
  }

  constructor(private opts: WasiOptions) {
    const explicitMachineId =
      opts.machineId !== undefined ? validateMachineId(opts.machineId) : undefined
    const preopens = Object.entries(opts.preopens)
    for (const [name] of preopens) {
      if (name.includes("\0") || !isCanonicalPath(name)) throw new FilesystemError(EINVAL)
    }
    const reserved = new Set<number>()
    for (const fd of opts.reservedFds ?? []) {
      if (!Number.isInteger(fd) || fd < 0 || fd > MAX_DESCRIPTOR || reserved.has(fd))
        throw new RangeError("invalid or duplicate reserved descriptor number")
      reserved.add(fd)
    }
    this.descriptors.attachKernelControl(opts.fs.descriptorControl)
    this.guestWait = wasiWaitControl(opts)
    // A `/dev/null` slot another lane opened is the same device here.
    this.descriptors.setDeviceMaterializer(DeviceEndpoint.NULL, () => createNullDevice())
    // The kernel never allocates the host-call number, so no descriptor can collide with it.
    if (opts.hostCallFd !== undefined) this.descriptors.reserve(opts.hostCallFd)
    this.args = opts.args.map((a) => encoder.encode(`${a}\0`))
    this.env = Object.entries(opts.env).map(([k, v]) => encoder.encode(`${k}=${v}\0`))
    for (const which of [0, 1, 2] as const) {
      // A binding installs a reserved number, and a number the process already holds (a staged
      // slot, or a sibling lane's) is that descriptor: the default terminal takes neither.
      if (opts.stdio?.[which] === null || reserved.has(which)) continue
      if (this.descriptors.occupied(which)) continue
      this.descriptors.openAt(
        which,
        opts.stdio?.[which] ?? {
          kind: NodeKinds.TERMINAL,
          read: (chunks) => (which === 0 ? this.readStdin(chunks) : 0),
          // stdin's preview1 callback may block. Async guests need an explicit nonblocking
          // endpoint supplied through stdio; they must not enter that callback accidentally.
          tryRead: which === 0 && opts.stdin ? undefined : () => 0,
          write: (chunks) => this.writeTerminal(which, chunks),
          tryWrite: (chunks) => this.writeTerminal(which, chunks),
          readiness: () => ({
            readable: true,
            writable: true,
            hangup: which === 0 && !this.opts.stdin,
          }),
        },
        RIGHTS_TTY,
        RIGHTS_TTY,
      )
    }
    this.state = {
      opts,
      descriptors: this.descriptors,
      memory: undefined!,
      ttyDevices: opts.ttyDevices,
      explicitMachineId,
      posixLockedHandles: new Set(),
    }
    // Preopens are contiguous from fd 3 in the absence of bindings, and fill only the
    // lowest gaps that incoming child targets do not reserve. This keeps libc discovery
    // bounded by the occupied prefix rather than by a sparse high descriptor.
    let fd = FIRST_PREOPEN_FD
    for (const [name, path] of preopens) {
      while (reserved.has(fd) || this.descriptors.occupied(fd)) {
        if (fd === this.descriptors.highestDescriptor)
          throw new RangeError("descriptor table is full")
        fd++
      }
      if (fd > this.descriptors.highestDescriptor) throw new RangeError("descriptor table is full")
      const handle = opts.fs.preopen(path, fd)
      if (name === "/" && path === "/") this.state.literalRoot = handle
      const rights = RIGHTS_ALL | RIGHTS_SET_MODE
      this.openFileAt(fd, { kind: NodeKinds.DIRECTORY, handle }, rights, rights, name)
      fd++
    }
    if (opts.fs.locks) {
      this.descriptors.setOnClose((closed) => releasePosixHandle(this.state, closed.resource))
    }
    const state = this.state
    this.filesystem = Object.freeze({
      path_open_cooperative: (
        dirfd: number,
        dirflags: number,
        pathPtr: number,
        pathLen: number,
        oflags: number,
        rightsBase: bigint,
        rightsInheriting: bigint,
        fdflags: number,
        expectedAlias: bigint,
        outPtr: number,
      ) =>
        state.descriptors.inForkChild
          ? ENOSYS
          : pathOpenCooperative(
              state,
              dirfd,
              dirflags,
              pathPtr,
              pathLen,
              oflags,
              rightsBase,
              rightsInheriting,
              fdflags,
              expectedAlias,
              outPtr,
            ),
      fd_reopen_alias: reopenAlias.bind(null, state),
      path_permissions_get: pathPermissions.bind(null, state),
      path_filestat_set_mode: pathSetMode.bind(null, state),
      fd_filestat_set_mode: this.descriptorCall(
        RIGHT_FD_FILESTAT_SET_MODE,
        (resource, mode: number) => {
          if (resource.kind === NodeKinds.TERMINAL) return setTerminalMode(state, resource, mode)
          if (resource.kind !== NodeKinds.FILE && resource.kind !== NodeKinds.DIRECTORY)
            return ENOTSUP
          return this.opts.fs.setMode?.(resource.handle, mode >>> 0) ?? ENOTSUP
        },
      ),
      path_realpath: pathRealpath.bind(null, state),
      path_probe: pathProbe.bind(null, state),
      watch_open: watchOpen.bind(null, state),
      watch_ready: () => {
        if (state.descriptors.inForkChild) return ENOSYS
        return state.watches?.ready() ? 1 : 0
      },
      watch_read: (id: number, ptr: number, len: number, out: number) =>
        state.descriptors.inForkChild ? ENOSYS : watchRead(state, id, ptr, len, out),
      watch_next: (id: number, ptr: number, len: number, out: number) =>
        state.descriptors.inForkChild ? ENOSYS : watchNext(state, id, ptr, len, out),
      watch_close: (id: number) =>
        state.descriptors.inForkChild ? ENOSYS : (state.watches?.close(id >>> 0) ?? EBADF),
      fd_flock: fdFlock.bind(null, state),
      fd_lock: fdLock.bind(null, state),
    })
  }

  private openFileAt(
    fd: number,
    resource: Extract<Resource, { kind: "file" | "directory" }>,
    base: bigint,
    inheriting: bigint,
    preopen?: string,
  ): number {
    this.opts.fs.retain(resource.handle)
    return this.descriptors.openAt(
      fd,
      resource,
      base,
      inheriting,
      () => releaseOriginOfd(this.opts.fs, resource),
      preopen,
    )
  }

  /** Release all POSIX process-scoped byte-range locks held by this guest. */
  releasePosixLocks(): void {
    const locked = this.state.posixLockedHandles
    if (locked.size === 0) return
    const handles = Array.from(locked)
    locked.clear()
    const pid = this.opts.pid ?? 1
    for (let i = 0; i < handles.length; i++) {
      this.opts.fs.locks?.releasePosix(handles[i]!, pid)
    }
  }

  /** Suppress per-descriptor POSIX lock release during thread-member teardown. */
  suppressPosixClose(): void {
    this.descriptors.setOnClose(undefined)
    this.state.posixLockedHandles.clear()
  }

  /** runtime_proc uses positive errno and checks output memory before changing the inode. */
  fdReopen(fd: number, oflags: number, fdflags: number, base: bigint, out: number): number {
    try {
      return reopenFd(this.state, fd >>> 0, oflags, fdflags, base, 0n, out)
    } catch (error) {
      if (isInstance(error, FilesystemError)) return error.errno
      throw error
    }
  }

  /** Runs `_start`; returns the exit code. */
  start(instance: WebAssembly.Instance, beforeStart?: () => void): number {
    return this.launch(instance, beforeStart) ?? 0
  }

  /** Runs `_start`; returns the `proc_exit` code, or null when `_start` returned without exiting. */
  launch(instance: WebAssembly.Instance, beforeStart?: () => void): number | null {
    const memory = instance.exports.memory ?? this.importedMemory
    if (!(memory instanceof WebAssembly.Memory))
      throw new TypeError("guest has no exported or supplied memory")
    const start = instance.exports._start
    if (typeof start !== "function") throw new TypeError("guest has no _start entry point")
    if (this.boundMemory && this.boundMemory !== memory)
      throw new TypeError("cannot replace bound WASI memory")
    this.state.memory = memoryViews(memory)
    // The final startup layout: exec has installed its bindings and closed unlisted preopens.
    wasiRooted(this.state)
    return this.enter(() => start(), beforeStart)
  }

  /**
   * Runs a secondary thread's `wasi_thread_start(tid, startArg)` on the memory its imports bound;
   * returns the `proc_exit` code, or null when the thread returned. It enters as `launch` does.
   */
  enterThread(instance: WebAssembly.Instance, tid: number, startArg: number): number | null {
    const entry = instance.exports.wasi_thread_start
    if (typeof entry !== "function") throw new TypeError("guest has no wasi_thread_start entry")
    if (!this.boundMemory) throw new TypeError("thread entry has no bound memory")
    wasiRooted(this.state)
    return this.enter(() => entry(tid, startArg), undefined)
  }

  /** Enter guest code with `run`; returns the `proc_exit` code, or null when `run` returned. */
  private enter(run: () => unknown, beforeStart: (() => void) | undefined): number | null {
    // Hosts commit entry after all fallible setup, with no user hook before the call.
    beforeStart?.()
    // While the guest runs, a descriptor lookup's kernel wait unwinds on a fatal signal and parks
    // for a job stop; the host's own lookups before and after wait without the guest's control.
    this[resumeCommand]()
    try {
      run()
      // A guest that left keeps its exit, even when JavaScript swallowed the trap and it returned.
      this.exit.enter()
      return null
    } catch (err) {
      const reason = this.exit.reason(err)
      if (isInstance(reason, WasiExit)) return reason.code
      throw reason
    } finally {
      this.descriptors.superviseKernelWaits(undefined)
      this.opts.fs.supervisePathWaits?.(undefined)
    }
  }

  /** Re-enter the same command after a suspension. Bindings and the original root layout
   * belong to the image, even if its descriptor table changed during the command. */
  [resumeCommand](): void {
    this.descriptors.superviseKernelWaits(this.guestWait)
    this.opts.fs.supervisePathWaits?.(this.guestWait)
  }

  /** Bind one process memory before reactors, side modules or host callbacks execute. */
  bindMemory(memory: WebAssembly.Memory): void {
    if (!(memory instanceof WebAssembly.Memory)) throw new TypeError("expected WebAssembly.Memory")
    if (this.boundMemory && this.boundMemory !== memory)
      throw new TypeError("cannot replace bound WASI memory")
    this.boundMemory = memory
    this.state.memory = memoryViews(memory)
    wasiRooted(this.state)
  }

  /** Preview1 `fd_write` over the bound memory, for a host program that owns no instance. */
  fdWrite(fd: number, iovs: number, count: number, nwritten: number): number {
    this.hostWrite ??= this.wrap("fd_write", this.functions().fd_write) as FdWrite
    try {
      return this.hostWrite(fd, iovs, count, nwritten)
    } catch (error) {
      throw this.exit.reason(error)
    }
  }

  /** Serve `runtime_fs` imports beyond core's, such as the libc profile (core/wasi/libc-profile.ts). */
  extendFilesystem(entries: FilesystemImports): void {
    this.extension = entries
  }

  /** Attach or replace the terminal devices (backing `/dev/{ptmx,tty,console,pts/N}`). */
  setTtyDevices(devices: TtyDevices | undefined): void {
    this.state.ttyDevices = devices
  }

  /** Whether `module` imports a `runtime_fs` name that neither core nor an extension serves. */
  needsFilesystemExtension(module: WebAssembly.Module): boolean {
    const extension = this.extension
    return WebAssembly.Module.imports(module).some(
      (imp) =>
        imp.module === WasmImportModule.RuntimeFs &&
        !Object.hasOwn(this.filesystem, imp.name) &&
        !(extension && Object.hasOwn(extension, imp.name)),
    )
  }

  /** Link preview1, inode permission queries and explicit adapter imports, including memory. */
  imports(
    module: WebAssembly.Module,
    bindings?: {
      readonly env: WebAssembly.ModuleImports
      readonly "GOT.mem"?: WebAssembly.ModuleImports
      readonly "GOT.func"?: WebAssembly.ModuleImports
    },
  ): WebAssembly.Imports {
    const impl: Record<string, (...args: never[]) => number | void> = this.functions()
    const filesystem = this.filesystem
    const resolveSuppliedNamespace = (moduleName: string) => {
      if (
        (moduleName === "env" || moduleName === "GOT.mem" || moduleName === "GOT.func") &&
        bindings
      ) {
        return bindings[moduleName]
      }
      if (this.opts.namespaces && Object.hasOwn(this.opts.namespaces, moduleName)) {
        return this.opts.namespaces[moduleName]
      }
      return undefined
    }
    const extension = this.extension
    const resolveImport = (imp: WebAssembly.ModuleImportDescriptor) => {
      if (imp.module === WasmImportModule.RuntimeFs && imp.kind === "function") {
        if (Object.hasOwn(filesystem, imp.name)) return this.wrap(imp.name, filesystem[imp.name]!)
        if (imp.name === CWD_ROUTE_IMPORT && extension && Object.hasOwn(extension, imp.name))
          return this.exit.boundary(extension[imp.name]!)
        return extension && Object.hasOwn(extension, imp.name)
          ? this.wrap(imp.name, extension[imp.name]!)
          : undefined
      }
      if (imp.module === WasmImportModule.WasiPreview1 && imp.kind === "function") {
        return Object.hasOwn(impl, imp.name) ? this.wrap(imp.name, impl[imp.name]!) : undefined
      }
      const supplied = resolveSuppliedNamespace(imp.module)
      const resolved =
        supplied && Object.hasOwn(supplied, imp.name) ? supplied[imp.name] : undefined
      const linked = bindings !== undefined && Object.hasOwn(bindings, imp.module)
      return this.guardSuppliedImport(imp, resolved, linked)
    }
    const out: WebAssembly.Imports = Object.create(null)
    this.importedMemory = undefined
    for (const imp of WebAssembly.Module.imports(module)) {
      const ns = (out[imp.module] ??= Object.create(null))
      const value = resolveImport(imp)
      if (value === undefined)
        throw new TypeError(`unsupported import ${imp.module}.${imp.name} (${imp.kind})`)
      if (imp.kind === WasmJsKind.Memory) {
        if (!(value instanceof WebAssembly.Memory))
          throw new TypeError(`import ${imp.module}.${imp.name} must be WebAssembly.Memory`)
        if (this.importedMemory && this.importedMemory !== value)
          throw new TypeError("multiple imported memories are unsupported")
        this.bindMemory(value)
        this.importedMemory = value
      }
      ns[imp.name] = value
    }
    return out
  }

  /** Names of the preview1 functions this shim implements. */
  static implemented(): string[] {
    const names = Object.keys(Wasi.prototype.functions())
    names.sort()
    return names
  }

  /** `linked` marks a link group's own binding: another guest module's function, or its memory. */
  private guardSuppliedImport(
    imp: WebAssembly.ModuleImportDescriptor,
    resolved: WebAssembly.ImportValue | undefined,
    linked: boolean,
  ): WebAssembly.ImportValue | undefined {
    if (imp.kind !== "function" || typeof resolved !== "function") return resolved
    const { guardImport: guard } = this.opts
    const { exit } = this
    const fn = resolved as (...args: unknown[]) => unknown
    const runtimeProc = imp.module === WasmImportModule.RuntimeProc
    // Both check for themselves. A checkpoint reports a fatal signal through its result, but it
    // also runs signal handlers, and a handler can exit.
    const selfGuarded =
      runtimeProc && (imp.name === WasmForkImport.Restore || imp.name === WASM_FATAL_IMPORT)
    if (!guard || selfGuarded) return linked ? resolved : exit.boundary(fn)
    const refuse = (result: unknown) => {
      if (typeof result === "number" && result < 0) this.opts.checkRefusal?.()
      return result
    }
    // Its modes guard and park for themselves.
    if (runtimeProc && imp.name === "signal")
      return (...args: unknown[]) => {
        exit.enter()
        try {
          return refuse(fn(...args))
        } catch (error) {
          throw exit.leave(error)
        }
      }
    // Supervised waits own their resume gate. Their terminal sentinel must reach
    // the Wasm trap instruction without another, guest-catchable host callback.
    const supervisedWait =
      runtimeProc && (imp.name === WasmWaitImport.Wait32 || imp.name === WasmWaitImport.Wait64)
    return (...args: unknown[]) => {
      exit.enter()
      try {
        guard(imp.name)
        const result = fn(...args)
        if (supervisedWait) return result
        workerWrites?.checkpoint()
        return refuse(result)
      } catch (error) {
        throw exit.leave(error)
      }
    }
  }

  /**
   * A WASI import as the guest calls it. A successful call enters one `try`: engines charge for a
   * second one, and it doubled the cost of a call in Firefox. Rarer steps use `exit.boundary`.
   */
  private wrap(name: string, fn: (...args: never[]) => number | void) {
    const trace = this.opts.trace
    const { exit } = this
    const call = (args: never[]) => {
      const outer = this.inImport
      let running = false
      try {
        if (name === "proc_exit" && this.descriptors.inForkChild)
          throw new Error("wasi_snapshot_preview1.proc_exit is forbidden in fork child mode")
        forgetHandlerError()
        this.inImport = true
        running = true
        const result = fn(...args)
        if (trace) trace(`${name}(${args.join(", ")}) = ${result}`)
        running = false
        this.inImport = outer
        // It can end the guest too, so it belongs in the `try`.
        workerWrites?.checkpoint()
        return result
      } catch (error) {
        this.inImport = outer
        return this.importFailure(name, error, running)
      }
    }
    // A signal handler can enter another import before its caller returns. In particular
    // an import with no descriptor must never inherit the interrupted operation's grants.
    const nested = exit.boundary((args: never[]) => {
      const control = this.opts.fs.descriptorControl
      return control ? control.withGrantRights([], () => call(args)) : call(args)
    })
    const checkRefusal = exit.boundary(() => this.opts.checkRefusal?.())
    return (...args: never[]) => {
      exit.enter()
      if (this.opts.guardImport) this.runGuard(name)
      const result = this.inImport ? nested(args) : call(args)
      // Errors are positive in Preview 1 and have either sign in runtime_fs. The check also runs
      // for `watch_ready`'s answer 1, which is not an error.
      if (result) checkRefusal()
      return result
    }
  }

  /** Its own `try`, because a guard inside the import's slows every call in Firefox. */
  private runGuard(name: string): void {
    try {
      this.opts.guardImport?.(name)
    } catch (error) {
      throw this.exit.leave(error)
    }
  }

  /** The errno for what import `name` threw, or a throw: only a `running` import has an errno. */
  private importFailure(name: string, error: unknown, running: boolean): number {
    try {
      if (!running) throw error
      try {
        return importFailureErrno(this.opts, name, error)
      } finally {
        workerWrites?.checkpoint()
      }
    } catch (thrown) {
      throw this.exit.leave(thrown)
    }
  }

  private view(): DataView {
    return this.state.memory.view()
  }

  private statWriter?: DataViewFilestatWriter
  private extension?: FilesystemImports

  /** The one filestat writer, pointed at the current memory view. */
  private filestatWriter(): DataViewFilestatWriter {
    const view = this.view()
    return this.statWriter?.at(view) ?? (this.statWriter = new DataViewFilestatWriter(view))
  }

  private bytes(): Uint8Array {
    return this.state.memory.bytes()
  }

  private iovecs(ptr: number, count: number): Uint8Array[] {
    return guestIovecs(this.state.memory, ptr, count)
  }

  private socketCall(
    fd: number,
    right: bigint,
    run: (socket: Stream, rights: bigint) => number,
  ): number {
    const entry = openedDescriptor(this.descriptors, fd >>> 0)
    if (!entry) return EBADF
    if (entry.resource.kind !== NodeKinds.SOCKET) return ENOTSOCK
    if ((entry.rightsBase & right) !== right) return ENOTCAPABLE
    const socket = entry.resource
    return this.descriptors.withGrantRight(entry, right, () => run(socket, entry.rightsBase))
  }

  private socketAccept(socket: Stream, rights: bigint, flags: number, out: number): number {
    if (!socket.accept) return EINVAL
    if (flags & ~FDFLAG_NONBLOCK) return EINVAL
    if (out + 4 > this.bytes().length) return EFAULT
    if (!(rights & RIGHT_SOCK_ACCEPT)) return ENOTCAPABLE
    const accepted = socket.accept(flags)
    if (typeof accepted === "number") {
      this.opts.signalDispatcher?.dispatchAfterEffect()
      return -accepted
    }
    const release =
      accepted.kernelHandle !== undefined
        ? () => this.opts.fs.release(accepted.kernelHandle!)
        : () => accepted.close?.()
    let next: number | undefined
    try {
      const output = this.view()
      if (out + 4 > output.byteLength) return EFAULT
      next = this.descriptors.add(new OpenDescription(accepted, release), {
        rightsBase: rights & ~RIGHT_SOCK_ACCEPT,
        rightsInheriting: 0n,
      })
      output.setUint32(out, next, true)
      this.opts.signalDispatcher?.dispatchAfterEffect()
      return SUCCESS
    } finally {
      if (next === undefined) release()
    }
  }

  private interruptPending(): boolean {
    if (this.opts.interruptPending) return this.opts.interruptPending()
    return this.opts.interrupt !== undefined && controlLoad(this.opts.interrupt, 0) !== 0
  }

  private streamTransfer(
    entry: Descriptor,
    right: bigint,
    transfer: (held?: HoldWhile) => number,
  ): number {
    const { fs, threaded = false } = this.opts
    return withPipeHeld({ entry, right, table: this.descriptors, fs, threaded }, transfer)
  }

  private finishStreamWrite(
    resource: Stream,
    chunks: readonly Uint8Array[],
    result: number,
  ): number {
    if (result !== -EPIPE || resource.suppressSigpipe) return result
    // Linux's write on a socket reaches sendmsg, which signals even for no bytes, where
    // pipe_write returns 0 for none before it looks for a reader.
    const signals =
      resource.kind === NodeKinds.SOCKET ||
      (resource.kind === NodeKinds.PIPE && hasNonEmptyChunks(chunks))
    if (signals) this.opts.raiseSigpipe?.()
    return result
  }

  private runInterruptibleIo(op: () => number, outPtr: number): number {
    const out = outPtr >>> 0
    return runInterruptibleImport(
      this.opts.signalDispatcher,
      () => {
        const result = op()
        if (result === -EINTR && this.interruptPending()) {
          throw new RestartError(RestartClass.SYS)
        }
        workerWrites?.checkpoint()
        return wasiWriteResult(this.state, result, out)
      },
      () => EINTR,
    )
  }

  private checkedIovecs(ptr: number, count: number, out: number, flagsOut?: number) {
    return checkedGuestIovecs(this.state.memory, ptr, count, out, flagsOut)
  }

  private runSocketIo(
    ptr: number,
    count: number,
    out: number,
    op: (chunks: readonly Uint8Array[]) => number,
    flagsOut?: number,
    roflags: () => number = () => Roflags.NONE,
  ): number {
    return runInterruptibleImport(
      this.opts.signalDispatcher,
      () => {
        const chunks = this.checkedIovecs(ptr, count, out, flagsOut)
        if (typeof chunks === "number") return chunks
        const result = op(chunks)
        if (result < 0) return -result
        workerWrites?.checkpoint()
        if (flagsOut !== undefined) this.view().setUint16(flagsOut >>> 0, roflags(), true)
        return wasiWriteResult(this.state, result, out >>> 0)
      },
      () => EINTR,
    )
  }

  /**
   * Resolve the guest path `ptr`/`len` beneath directory `dirfd`, which must hold WASI `right`,
   * and run `op` on it; the kernel checks `right` against the directory's slot for every request
   * the lookup and `op` make.
   */
  private pathCall(
    dirfd: number,
    ptr: number,
    len: number,
    right: bigint,
    final: FinalLookup,
    op: (path: ResolvedPath) => number,
  ): number {
    const name = readPathOperand(this.state, dirfd, ptr, len)
    return withPathDir(this.state, dirfd, right, (target) => {
      const path = this.resolveIn(target, name, final)
      return typeof path === "number" ? path : op(path)
    })
  }

  /**
   * `pathCall` for an operation naming two paths, each beneath its own directory with its own
   * right; the kernel checks both rights for every request the lookups and `op` make.
   */
  private pathPairCall(
    from: PathOperand,
    to: PathOperand,
    op: (from: ResolvedPath, to: ResolvedPath) => number,
  ): number {
    const oldName = readPathOperand(this.state, from.fd, from.ptr, from.len)
    const newName = readPathOperand(this.state, to.fd, to.ptr, to.len)
    const source = resolvePathDir(this.state, from.fd)
    if (typeof source === "number") return source
    if ((source.entry.rightsBase & from.right) !== from.right) return ENOTCAPABLE
    const target = resolvePathDir(this.state, to.fd)
    if (typeof target === "number") return target
    if ((target.entry.rightsBase & to.right) !== to.right) return ENOTCAPABLE
    const checks = [
      { entry: source.entry, right: from.right },
      { entry: target.entry, right: to.right },
    ]
    return this.descriptors.withGrantRights(checks, () => {
      const fromPath = this.resolveIn(source, oldName, from.final)
      if (typeof fromPath === "number") return fromPath
      // A pair that creates its second name is link(2), which looks its source up first.
      if (to.final === FinalLookup.CREATE && fromPath.node === undefined) return ENOENT
      const toPath = this.resolveIn(target, newName, to.final)
      return typeof toPath === "number" ? toPath : op(fromPath, toPath)
    })
  }

  private resolveIn(target: PathDir, path: string, final: FinalLookup): ResolvedPath | number {
    const resolved = resolvePath(
      this.opts.fs,
      target.handle,
      path,
      followsFinal(final, path),
      wasiRooted(this.state),
      true,
      target.allowAbsolute,
    )
    if (final !== FinalLookup.CREATE) return resolved
    return createTarget(this.state, target, path, resolved)
  }

  /** Readiness of this process's guest watches, when its filesystem can watch. */
  get filesystemWatches(): GuestWatchReadiness | undefined {
    return watchTable(this.state)
  }

  /** Forget guest watch ids at exit. The filesystem session's close releases subscriptions. */
  dropWatches(): void {
    this.state.watches?.drop()
  }

  /** Write `record` for a descriptor (docs/host-abi.md). */
  fdFilestat(entry: Descriptor, ptr: number, record: FilestatRecord): number {
    ptr >>>= 0
    if (ptr + record.bytes > this.bytes().length) return EFAULT
    const resource = entry.resource
    const encode = record.encode
    if (resource.kind === NodeKinds.DEVICE && resource.virtualFile) {
      const { file, data } = resource.virtualFile
      encode(this.filestatWriter(), ptr, syntheticFileStat(file, data.length), FT_FILE)
      return SUCCESS
    }
    let streamType = FT_CHAR
    if (resource.kind === NodeKinds.PIPE) streamType = FT_UNKNOWN
    else if (resource.kind === NodeKinds.SOCKET) streamType = resource.filetype?.() ?? FT_SOCKET
    let node: FileStat | null = null
    // A stream with no inode still has a device number when it is a character device, and a
    // kernel pipe or socket end the inode number its link text names.
    let stream: StreamIdentity | undefined
    if (
      resource.kind === NodeKinds.FILE ||
      resource.kind === NodeKinds.DIRECTORY ||
      resource.kind === NodeKinds.PATH
    ) {
      node = this.opts.fs.stat(resource.handle)
    } else if (resource.kind === NodeKinds.TERMINAL) {
      node = resource.stat?.() ?? null
      stream = { rdev: DeviceNumber.CONSOLE }
    } else if (resource.kind === NodeKinds.DEVICE && resource.device === SyntheticName.NULL) {
      node = nullDeviceNode(this.state)
    } else if (
      resource.kind === NodeKinds.PIPE &&
      resource.fifo &&
      resource.kernelHandle !== undefined
    ) {
      node = this.opts.fs.stat(resource.kernelHandle)
    } else if (resource.kind === NodeKinds.PIPE || resource.kind === NodeKinds.SOCKET) {
      stream = { ino: descriptorEndpointInode(entry) }
    }
    encode(this.filestatWriter(), ptr, node, streamType, stream)
    return SUCCESS
  }

  /** Write `record` for a path beneath a directory descriptor. */
  pathFilestat(
    fd: number,
    flags: number,
    ptr: number,
    len: number,
    buf: number,
    record: FilestatRecord,
  ): number {
    const name = readPathOperand(this.state, fd, ptr, len)
    return runInterruptibleImport(
      this.state.opts.signalDispatcher,
      () => {
        const res = withPathDir(this.state, fd, RIGHT_PATH_FILESTAT_GET, (target) =>
          this.pathFilestatIn(target, flags, name, buf >>> 0, record),
        )
        if (res === EINTR && this.interruptPending()) {
          throw new RestartError(RestartClass.SYS)
        }
        return res
      },
      () => EINTR,
      { postEffect: false },
    )
  }

  private pathFilestatIn(
    target: PathDir,
    flags: number,
    name: string,
    buf: number,
    record: FilestatRecord,
  ): number {
    if (buf + record.bytes > this.bytes().length) return EFAULT
    const answer = pathStatAnswer(this.state, target, flags, name)
    if (typeof answer === "number") return answer
    if ("descriptor" in answer) return this.fdFilestat(answer.descriptor, buf, record)
    record.encode(this.filestatWriter(), buf, answer.node, answer.filetype)
    return SUCCESS
  }

  /** Create a directory asking `mode`, or Preview 1's default without one. */
  createDirectory(fd: number, ptr: number, len: number, mode?: number): number {
    return this.pathCall(fd, ptr, len, RIGHT_PATH_CREATE_DIRECTORY, FinalLookup.CREATE, (path) => {
      const result = this.opts.fs.create(path, "directory", false, undefined, mode)
      return typeof result === "number" ? SUCCESS : result.error
    })
  }

  /** `mkfifo`: create a FIFO asking `mode`. The `CREATE` lookup answers an existing entry with
   * `EEXIST`; the filesystem answers a trailing slash on a missing one with `ENOENT`. */
  createFifo(fd: number, ptr: number, len: number, mode: number): number {
    return this.pathCall(fd, ptr, len, RIGHT_PATH_CREATE_FILE, FinalLookup.CREATE, (path) =>
      this.opts.fs.createFifo(path, mode),
    )
  }

  /** `truncate`: see {@link truncatePathIn}. */
  truncatePath(fd: number, ptr: number, len: number, size: bigint): number {
    const name = readPathOperand(this.state, fd, ptr, len)
    return withPathDir(this.state, fd, RIGHT_PATH_FILESTAT_SET_SIZE, (target) =>
      truncatePathIn(this.state, target, name, size),
    )
  }

  /** Write the target of symlink `node` to guest `buf` (at most `capacity` bytes), its length to `used`. */
  /**
   * As Linux's `readlinkat(fd, "")`: the link a path-only descriptor opened with `O_NOFOLLOW` names.
   * Any other descriptor names no symbolic link, which is ENOENT.
   */
  private readlinkDescriptor(fd: number, buf: number, capacity: number, used: number): number {
    const entry = this.descriptors.get(fd >>> 0)
    if (!entry) return fd >>> 0 === WASI_AT_FDCWD ? ENOENT : EBADF
    const { resource } = entry
    if (resource.kind !== NodeKinds.PATH || resource.target !== PathTarget.SYMLINK) return ENOENT
    if ((entry.rightsBase & RIGHT_PATH_READLINK) === 0n) return ENOTCAPABLE
    return this.descriptors.withGrantRight(entry, RIGHT_PATH_READLINK, () =>
      this.readlinkInto(resource.handle, buf, capacity, used),
    )
  }

  private readlinkInto(node: FileHandle, buf: number, capacity: number, used: number): number {
    let target: string
    try {
      target = this.opts.fs.readlink(node)
    } catch (error) {
      if (!(error instanceof FilesystemError)) throw error
      return error.errno
    }
    const output = this.state.memory.range(buf, capacity)
    const result = this.state.memory.range(used, WasiSize.Bytes)
    const count = writePathBytes(target, output)
    new DataView(result.buffer, result.byteOffset, WasiSize.Bytes).setUint32(0, count, true)
    return SUCCESS
  }

  private setTimes(handle: FileHandle, atim: bigint, mtim: bigint, flags: number): number {
    const times = requestedTimes(atim, mtim, flags)
    if (typeof times === "number") return times
    if (times[0] === null && times[1] === null) return SUCCESS
    return this.opts.fs.setTimes(handle, times[0], times[1])
  }

  private writeOut(
    file: Extract<Resource, { kind: "file" }>,
    iovs: number,
    count: number,
    at: number | null,
  ): number {
    if (count === 0) return 0
    const chunks = this.iovecs(iovs, count)
    let empty = true
    for (let i = 0; i < chunks.length; i++) {
      if (chunks[i]!.length !== 0) {
        empty = false
        break
      }
    }
    // libc uses one empty vector for a zero-byte write or pwrite. Only devices
    // need the positional call. A plain write can also act on a control file.
    if (empty) {
      if (count !== 1) return 0
      if (at === null) return this.opts.fs.write(file.handle, chunks)
      if (!isCharacterDevice(file)) return 0
    }
    if (at !== null) return this.opts.fs.write(file.handle, chunks, at)
    // The kernel chooses append or cursor placement under the acquired description's lock.
    // A guest-side flag read could belong to a slot replaced before WRITE arrives.
    if (this.opts.fs.descriptorControl) return this.opts.fs.write(file.handle, chunks)
    const liveFlags = this.opts.fs.getFileFlags?.(file.handle)
    const isAppend = liveFlags !== undefined ? (liveFlags & FDFLAG_APPEND) !== 0 : file.append
    if (isAppend) {
      const result = this.opts.fs.append(file.handle, chunks)
      return typeof result === "number" ? result : result.written
    }
    return this.opts.fs.write(file.handle, chunks)
  }

  private readIn(
    file: Extract<Resource, { kind: "file" }>,
    chunks: Uint8Array[],
    at: number | null,
  ): number {
    if (at !== null) return this.opts.fs.read(file.handle, chunks, at)
    return this.opts.fs.read(file.handle, chunks)
  }

  /** An operation on an opened descriptor; a path-only one is `EBADF` (`withDescriptor`). */
  descriptorCall<Args extends unknown[]>(
    right: bigint,
    operation: (resource: OpenedResource, ...args: Args) => number,
  ): (fd: number, ...args: Args) => number {
    return this.entryCall(right, ({ resource }, ...args) => operation(resource, ...args))
  }

  private entryCall<Args extends unknown[]>(
    right: bigint,
    operation: (entry: OpenedDescriptor, ...args: Args) => number,
  ): (fd: number, ...args: Args) => number {
    return (fd, ...args) =>
      withDescriptor(this.descriptors, fd, right, (entry) =>
        isOpenedDescriptor(entry) ? operation(entry, ...args) : EBADF,
      )
  }

  private functions() {
    const sizes = (list: Uint8Array[], countPtr: number, sizePtr: number) => {
      const view = this.view()
      view.setUint32(countPtr >>> 0, list.length, true)
      view.setUint32(
        sizePtr >>> 0,
        list.reduce((n, a) => n + a.length, 0),
        true,
      )
      return SUCCESS
    }
    const fill = (list: Uint8Array[], ptrs: number, buf: number) => {
      ptrs >>>= 0
      buf >>>= 0
      const view = this.view()
      const mem = this.bytes()
      for (let i = 0; i < list.length; i++) {
        const item = list[i]!
        view.setUint32(ptrs + i * GuestPointer.Bytes, buf, true)
        mem.set(item, buf)
        buf += item.length
      }
      return SUCCESS
    }

    const sync = (resource: Resource) =>
      resource.kind === NodeKinds.FILE || resource.kind === NodeKinds.DIRECTORY
        ? (this.opts.fs.sync?.(resource.handle) ?? SUCCESS)
        : SUCCESS

    return {
      args_sizes_get: (countPtr: number, sizePtr: number) => sizes(this.args, countPtr, sizePtr),
      args_get: (argv: number, buf: number) => fill(this.args, argv, buf),
      environ_sizes_get: (countPtr: number, sizePtr: number) => sizes(this.env, countPtr, sizePtr),
      environ_get: (environ: number, buf: number) => fill(this.env, environ, buf),

      clock_res_get: (id: number, ptr: number) => {
        if (!isSupportedClock(id)) return EINVAL
        ptr >>>= 0
        if (ptr + 8 > this.bytes().length) return EFAULT
        this.view().setBigUint64(ptr, 1000n, true)
        return SUCCESS
      },
      clock_time_get: (id: number, _precision: bigint, ptr: number) => {
        if (!isSupportedClock(id)) return EINVAL
        ptr >>>= 0
        if (ptr + 8 > this.bytes().length) return EFAULT
        this.view().setBigUint64(ptr, nowNs(id), true)
        return SUCCESS
      },

      fd_advise: this.descriptorCall(RIGHT_FD_ADVISE, () => SUCCESS),
      fd_allocate: this.descriptorCall(
        RIGHT_FD_ALLOCATE,
        (resource, offset: bigint, len: bigint) => {
          if (resource.kind !== NodeKinds.FILE) return EINVAL
          const end = offset + len
          if (
            !isSupportedFileSize(offset) ||
            !isSupportedFileSize(len) ||
            !isSupportedFileSize(end)
          )
            return EFBIG
          return this.opts.fs.resize(resource.handle, end, false)
        },
      ),
      fd_close: (fd: number) => (this.descriptors.close(fd) ? SUCCESS : EBADF),
      fd_datasync: this.descriptorCall(RIGHT_FD_DATASYNC, sync),
      fd_sync: this.descriptorCall(RIGHT_FD_SYNC, sync),
      fd_fdstat_get: (fd: number, ptr: number) => {
        ptr >>>= 0
        if (fd >>> 0 === WASI_AT_FDCWD) {
          const target = resolvePathDir(this.state, fd)
          if (typeof target === "number") return target
          const view = this.view()
          view.setUint8(ptr + Fdstat.Filetype, FT_DIR)
          view.setUint16(ptr + Fdstat.Flags, 0, true)
          view.setBigUint64(ptr + Fdstat.RightsBase, target.entry.rightsBase, true)
          view.setBigUint64(ptr + Fdstat.RightsInheriting, target.entry.rightsInheriting, true)
          return SUCCESS
        }
        return withDescriptor(this.descriptors, fd, RIGHTS_NONE, (entry) =>
          writeFdstat(entry, this.opts.fs, this.view(), ptr),
        )
      },
      fd_fdstat_set_flags: (fd: number, flags: number) =>
        withDescriptor(this.descriptors, fd, RIGHT_FD_FDSTAT_SET_FLAGS, (entry) =>
          setFdFlags(entry, this.opts.fs, flags),
        ),
      fd_fdstat_set_rights: (fd: number, base: bigint, inheriting: bigint) =>
        this.descriptors.setRights(fd, BigInt.asUintN(64, base), BigInt.asUintN(64, inheriting)),
      // `fstat` serves a path-only descriptor too.
      fd_filestat_get: (fd: number, ptr: number) =>
        withDescriptor(this.descriptors, fd, RIGHT_FD_FILESTAT_GET, (entry) =>
          this.fdFilestat(entry, ptr, PREVIEW1_FILESTAT),
        ),
      fd_filestat_set_size: this.descriptorCall(
        RIGHT_FD_FILESTAT_SET_SIZE,
        (resource, size: bigint) => {
          if (resource.kind === NodeKinds.DEVICE && resource.virtualFile) return EACCES
          if (resource.kind !== NodeKinds.FILE) return EINVAL
          if (!isSupportedFileSize(size)) return EFBIG
          return this.opts.fs.resize(resource.handle, size, true)
        },
      ),
      fd_filestat_set_times: this.descriptorCall(
        RIGHT_FD_FILESTAT_SET_TIMES,
        (resource, atim: bigint, mtim: bigint, flags: number) => {
          if (resource.kind === NodeKinds.FILE || resource.kind === NodeKinds.DIRECTORY)
            return this.setTimes(resource.handle, atim, mtim, flags)
          return typeof requestedTimes(atim, mtim, flags) === "number" ? EINVAL : SUCCESS
        },
      ),
      // Linux's order (docs/host-abi.md): a negative offset is EINVAL before the descriptor's
      // kind decides. Past the largest file offset a read finds the end and a write is EFBIG.
      fd_pread: this.descriptorCall(
        RIGHT_FD_READ | RIGHT_FD_SEEK,
        (resource, iovs: number, count: number, offset: bigint, nreadPtr: number) => {
          if (offset < 0n) return EINVAL
          if (resource.kind === NodeKinds.DIRECTORY) return EISDIR
          if (resource.kind === NodeKinds.DEVICE && resource.virtualFile) {
            return wasiWriteResult(
              this.state,
              readVirtualFileBytes(
                resource.virtualFile.data,
                this.iovecs(iovs, count),
                Number(offset),
              ),
              nreadPtr,
            )
          }
          if (resource.kind !== NodeKinds.FILE && !isNullDevice(resource)) return ESPIPE
          if (!isSupportedFileSize(offset)) return wasiWriteResult(this.state, 0, nreadPtr)
          return this.runInterruptibleIo(() => {
            const chunks = this.iovecs(iovs, count)
            if (resource.kind !== NodeKinds.FILE) return resource.read(chunks)
            return this.readIn(resource, chunks, Number(offset))
          }, nreadPtr)
        },
      ),
      fd_pwrite: this.descriptorCall(
        RIGHT_FD_WRITE | RIGHT_FD_SEEK,
        (resource, iovs: number, count: number, offset: bigint, nwrittenPtr: number) => {
          if (offset < 0n) return EINVAL
          if (resource.kind === NodeKinds.DIRECTORY) return EISDIR
          if (resource.kind === NodeKinds.DEVICE && resource.virtualFile) return EACCES
          if (resource.kind !== NodeKinds.FILE && !isNullDevice(resource)) return ESPIPE
          if (!isSupportedFileSize(offset)) return EFBIG
          return this.runInterruptibleIo(() => {
            if (resource.kind !== NodeKinds.FILE) return resource.write(this.iovecs(iovs, count))
            return this.writeOut(resource, iovs, count, Number(offset))
          }, nwrittenPtr)
        },
      ),
      fd_prestat_get: (fd: number, ptr: number) => {
        const entry = this.descriptors.get(fd)
        if (!entry || entry.resource.kind !== NodeKinds.DIRECTORY || entry.preopen === undefined)
          return EBADF
        ptr >>>= 0
        const view = this.view()
        if (ptr + Prestat.Bytes > view.byteLength) return EFAULT
        view.setUint8(ptr, 0)
        view.setUint32(ptr + Prestat.DirNameLen, pathByteLength(entry.preopen), true)
        return SUCCESS
      },
      fd_prestat_dir_name: (fd: number, ptr: number, len: number) => {
        const entry = this.descriptors.get(fd)
        if (!entry || entry.resource.kind !== NodeKinds.DIRECTORY || entry.preopen === undefined)
          return EBADF
        ptr >>>= 0
        len = Math.min(len >>> 0, pathByteLength(entry.preopen))
        if (ptr + len > this.bytes().length) return EFAULT
        writePathBytes(entry.preopen, this.state.memory.range(ptr, len))
        return SUCCESS
      },
      fd_read: this.entryCall(
        RIGHT_FD_READ,
        (entry, iovs: number, count: number, nreadPtr: number) => {
          const { resource } = entry
          if (resource.kind === NodeKinds.DIRECTORY) return EISDIR
          if (resource.kind === NodeKinds.SOCKET) {
            return this.runSocketIo(iovs, count, nreadPtr, (chunks) =>
              (resource.fdflags ?? 0) & FDFLAG_NONBLOCK
                ? (resource.tryRead?.(chunks) ?? -ENOTSUP)
                : resource.read(chunks),
            )
          }
          if (resource.kind === NodeKinds.FILE) {
            return this.runInterruptibleIo(
              () => this.readIn(resource, this.iovecs(iovs, count), null),
              nreadPtr,
            )
          }
          return this.runInterruptibleIo(() => {
            const chunks = this.checkedIovecs(iovs, count, nreadPtr)
            if (typeof chunks === "number") return -chunks
            return this.streamTransfer(entry, RIGHT_FD_READ, (held) =>
              liveStreamFlags(resource, this.opts.fs) & FDFLAG_NONBLOCK
                ? (resource.tryRead?.(chunks) ?? -ENOTSUP)
                : resource.read(chunks, held),
            )
          }, nreadPtr)
        },
      ),
      fd_readdir: this.descriptorCall(
        RIGHT_FD_READDIR,
        (resource, buf: number, bufLen: number, cookie: bigint, usedPtr: number) => {
          if (resource.kind !== NodeKinds.DIRECTORY) return ENOTDIR
          const mem = this.bytes()
          buf >>>= 0
          bufLen >>>= 0
          usedPtr >>>= 0
          if (buf + bufLen > mem.length || usedPtr + 4 > mem.length) return 21
          const page = this.opts.fs.readdirPage(resource.handle, BigInt.asUintN(64, cookie), bufLen)
          this.state.memory.range(buf, page.length).set(page)
          this.view().setUint32(usedPtr, page.length, true)
          return SUCCESS
        },
      ),
      fd_renumber: (from: number, to: number) =>
        this.descriptors.renumber(from, to) ? SUCCESS : EBADF,
      fd_seek: (fd: number, offset: bigint, whence: number, newOffsetPtr: number) => {
        newOffsetPtr >>>= 0
        // Seeking by 0 from the cursor only reads it: `fd_tell` authorizes it as well as `fd_seek`.
        const right =
          offset === 0n && whence === VirtualWhence.CUR
            ? RIGHT_FD_TELL | RIGHT_FD_SEEK
            : RIGHT_FD_SEEK
        return withDescriptor(
          this.descriptors,
          fd,
          right,
          (entry) => {
            if (entry.resource.kind === NodeKinds.DIRECTORY) return EISDIR
            if (entry.resource.kind === NodeKinds.DEVICE && entry.resource.virtualFile) {
              const next = seekVirtualFile(entry.resource.virtualFile, offset, whence)
              if (typeof next === "number") return -next
              this.view().setBigUint64(newOffsetPtr, next, true)
              return SUCCESS
            }
            if (
              entry.resource.kind === NodeKinds.DEVICE &&
              entry.resource.device === SyntheticName.NULL
            ) {
              if (whence < 0 || whence >= SEEK_WHENCE.length) return EINVAL
              this.view().setBigUint64(newOffsetPtr, 0n, true)
              return SUCCESS
            }
            if (entry.resource.kind !== NodeKinds.FILE) return ESPIPE
            const mode = SEEK_WHENCE[whence]
            if (!mode) return EINVAL
            const handle = entry.resource.handle
            const pos = this.opts.fs.seek(handle, offset, mode)
            this.view().setBigUint64(newOffsetPtr, pos, true)
            return SUCCESS
          },
          true,
        )
      },
      fd_tell: this.descriptorCall(RIGHT_FD_TELL, (resource, ptr: number) => {
        ptr >>>= 0
        if (resource.kind === NodeKinds.DEVICE && resource.virtualFile) {
          const offset = tellVirtualFile(resource.virtualFile)
          if (typeof offset === "number") return -offset
          this.view().setBigUint64(ptr, offset, true)
          return SUCCESS
        }
        if (resource.kind === NodeKinds.DEVICE && resource.device === SyntheticName.NULL) {
          this.view().setBigUint64(ptr, 0n, true)
          return SUCCESS
        }
        if (resource.kind !== NodeKinds.FILE) return ESPIPE
        const pos = this.opts.fs.seek(resource.handle, 0n, SeekWhence.Current)
        this.view().setBigUint64(ptr, pos, true)
        return SUCCESS
      }),
      fd_write: this.entryCall(
        RIGHT_FD_WRITE,
        (entry, iovs: number, count: number, nwrittenPtr: number) => {
          const { resource } = entry
          if (resource.kind === NodeKinds.DIRECTORY) return EISDIR
          if (resource.kind === NodeKinds.FILE) {
            return this.runInterruptibleIo(
              () => this.writeOut(resource, iovs, count, null),
              nwrittenPtr,
            )
          }
          if (resource.kind === NodeKinds.SOCKET) {
            return this.runSocketIo(iovs, count, nwrittenPtr, (chunks) =>
              this.finishStreamWrite(
                resource,
                chunks,
                (resource.fdflags ?? 0) & FDFLAG_NONBLOCK
                  ? (resource.tryWrite?.(chunks) ?? -ENOTSUP)
                  : resource.write(chunks),
              ),
            )
          }
          return this.runInterruptibleIo(() => {
            const chunks = this.checkedIovecs(iovs, count, nwrittenPtr)
            if (typeof chunks === "number") return -chunks
            return this.finishStreamWrite(
              resource,
              chunks,
              this.streamTransfer(entry, RIGHT_FD_WRITE, (held) =>
                liveStreamFlags(resource, this.opts.fs) & FDFLAG_NONBLOCK
                  ? (resource.tryWrite?.(chunks) ?? -ENOTSUP)
                  : resource.write(chunks, held),
              ),
            )
          }, nwrittenPtr)
        },
      ),

      path_create_directory: (fd: number, ptr: number, len: number) =>
        this.createDirectory(fd, ptr, len),
      path_filestat_get: (fd: number, flags: number, ptr: number, len: number, buf: number) =>
        this.pathFilestat(fd, flags, ptr, len, buf, PREVIEW1_FILESTAT),
      path_filestat_set_times: (
        fd: number,
        flags: number,
        ptr: number,
        len: number,
        atim: bigint,
        mtim: bigint,
        fst: number,
      ) => {
        return this.pathCall(
          fd,
          ptr,
          len,
          RIGHT_PATH_FILESTAT_SET_TIMES,
          lookupFlags(flags),
          ({ node }) => (node === undefined ? ENOENT : this.setTimes(node, atim, mtim, fst)),
        )
      },
      path_link: (
        oldFd: number,
        flags: number,
        oldPtr: number,
        oldLen: number,
        newFd: number,
        newPtr: number,
        newLen: number,
      ) => {
        return this.pathPairCall(
          {
            fd: oldFd,
            ptr: oldPtr,
            len: oldLen,
            right: RIGHT_PATH_LINK_SOURCE,
            final: lookupFlags(flags),
          },
          {
            fd: newFd,
            ptr: newPtr,
            len: newLen,
            right: RIGHT_PATH_LINK_TARGET,
            final: FinalLookup.CREATE,
          },
          (from, to) => this.opts.fs.link(from, to),
        )
      },
      path_open: (
        fd: number,
        dirflags: number,
        ptr: number,
        len: number,
        oflags: number,
        rightsBase: bigint,
        rightsInheriting: bigint,
        fdflags: number,
        fdOut: number,
      ) =>
        pathOpen(
          this.state,
          fd,
          dirflags,
          ptr,
          len,
          oflags,
          rightsBase,
          rightsInheriting,
          fdflags,
          fdOut,
        ),
      path_readlink: (
        fd: number,
        ptr: number,
        len: number,
        buf: number,
        capacity: number,
        used: number,
      ) => {
        ptr >>>= 0
        len >>>= 0
        buf >>>= 0
        capacity >>>= 0
        used >>>= 0
        const size = this.bytes().length
        if (ptr + len > size || buf + capacity > size || used + 4 > size) return 21
        if (len === 0) return this.readlinkDescriptor(fd, buf, capacity, used)
        // `link/` names what the link points to, so readlink of it fails EINVAL, as on Linux.
        return this.pathCall(fd, ptr, len, RIGHT_PATH_READLINK, FinalLookup.NOFOLLOW, ({ node }) =>
          node === undefined ? ENOENT : this.readlinkInto(node, buf, capacity, used),
        )
      },
      path_remove_directory: (fd: number, ptr: number, len: number) => {
        return this.pathCall(
          fd,
          ptr,
          len,
          RIGHT_PATH_REMOVE_DIRECTORY,
          FinalLookup.STRICT,
          (path) => this.opts.fs.removePath(path, true),
        )
      },
      path_rename: (
        oldFd: number,
        oldPtr: number,
        oldLen: number,
        newFd: number,
        newPtr: number,
        newLen: number,
      ) => {
        return this.pathPairCall(
          {
            fd: oldFd,
            ptr: oldPtr,
            len: oldLen,
            right: RIGHT_PATH_RENAME_SOURCE,
            final: FinalLookup.STRICT,
          },
          {
            fd: newFd,
            ptr: newPtr,
            len: newLen,
            right: RIGHT_PATH_RENAME_TARGET,
            final: FinalLookup.STRICT,
          },
          (from, to) => this.opts.fs.rename(from, to),
        )
      },
      path_symlink: (
        targetPtr: number,
        targetLen: number,
        fd: number,
        ptr: number,
        len: number,
      ) => {
        const target = wasiReadPathname(this.state, targetPtr, targetLen)
        return this.pathCall(fd, ptr, len, RIGHT_PATH_SYMLINK, FinalLookup.CREATE, (path) =>
          this.opts.fs.symlink(path, target),
        )
      },
      path_unlink_file: (fd: number, ptr: number, len: number) => {
        return this.pathCall(fd, ptr, len, RIGHT_PATH_UNLINK_FILE, FinalLookup.STRICT, (path) =>
          this.opts.fs.removePath(path, false),
        )
      },

      poll_oneoff: (inPtr: number, outPtr: number, nsubs: number, neventsPtr: number) =>
        pollOneoff(this.state, inPtr >>> 0, outPtr >>> 0, nsubs >>> 0, neventsPtr >>> 0),

      proc_exit: (code: number) => {
        // Match native process exits; negative i32 values must not alias child-control errors.
        const status = code & 0xff
        this.opts.exiting?.(status)
        this.dropWatches()
        if (this.opts.threaded) {
          this.descriptors.forget()
          throw new WasiExit(status)
        }
        this.releasePosixLocks()
        this.descriptors.dispose()
        throw new WasiExit(status)
      },
      proc_raise: () => ENOSYS,
      random_get: (ptr: number, len: number) => {
        ptr >>>= 0
        len >>>= 0
        const mem = this.bytes()
        if (ptr + len > mem.length) return EFAULT
        for (let at = 0; at < len; at += 65536) {
          const chunk = new Uint8Array(Math.min(65536, len - at))
          getRandomValues(chunk)
          mem.set(chunk, ptr + at)
        }
        return SUCCESS
      },
      sched_yield: () => SUCCESS,
      sock_accept: (fd: number, flags: number, out: number) =>
        this.socketCall(fd, RIGHTS_NONE, (socket, rights) =>
          this.socketAccept(socket, rights, flags, out >>> 0),
        ),
      sock_recv: (
        fd: number,
        data: number,
        count: number,
        flags: number,
        out: number,
        ro: number,
      ) =>
        this.socketCall(fd, RIGHT_FD_READ, (socket) => {
          if (flags & ~(Riflags.RECV_PEEK | Riflags.RECV_WAITALL)) return ENOTSUP
          let roflags: number = Roflags.NONE
          const receive = (chunks: readonly Uint8Array[]): number => {
            const received = socket.recv!(chunks, flags)
            if (typeof received === "number") return received
            if (received.truncated) roflags = Roflags.RECV_DATA_TRUNCATED
            return received.count
          }
          return this.runSocketIo(data, count, out, receive, ro, () => roflags)
        }),
      sock_send: (fd: number, siData: number, siLen: number, _flags: number, retPtr: number) => {
        if (fd !== this.opts.hostCallFd)
          return this.socketCall(fd, RIGHT_FD_WRITE, (socket) => {
            if (_flags !== 0) return ENOTSUP
            return this.runSocketIo(siData, siLen, retPtr, (chunks) =>
              this.finishStreamWrite(
                socket,
                chunks,
                (socket.fdflags ?? 0) & FDFLAG_NONBLOCK
                  ? socket.tryWrite!(chunks)
                  : socket.write(chunks),
              ),
            )
          })
        if (!this.hostCall || siLen !== 5) return ENOTSUP
        const view = this.view()
        const at = siData >>> 0
        const words = [0, 1, 2, 3, 4].map((i) => view.getInt32(at + HOST_CALL_WORD_BYTES * i, true))
        const result = this.hostCall(words[0]!, words.slice(1))
        // Reacquire after reentry for hosts without length-tracking wasm views.
        this.view().setInt32(retPtr >>> 0, result, true)
        return SUCCESS
      },
      sock_shutdown: (fd: number, how: number) =>
        this.socketCall(fd, RIGHT_SOCK_SHUTDOWN, (socket) => {
          if (how < 1 || how > 3) return EINVAL
          const result = socket.shutdown!(how)
          return result < 0 ? -result : SUCCESS
        }),
    }
  }
}
