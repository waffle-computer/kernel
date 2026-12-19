import {
  openRequestedWasiRights,
  RIGHTS_ALL,
  RIGHTS_SET_MODE,
  type AliasRightsPair,
} from "../../core/rights.js"
import { OpenAccess } from "../../core/open-access.js"
import { encodeBytePath } from "../bytes.js"
import type { VfsEngine } from "../engine.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { VfsOpenFile } from "../ofd.js"
import { openedResource } from "./canonical-ofd.js"
import { installFifo } from "./fifo-install.js"
import {
  CanonicalOfd,
  FD_RIGHT_STAT,
  MAX_OPEN_FDS_PER_PROCESS,
  OfdResourceKind,
  type LastRefDrop,
} from "./ofd.js"
import { openRightsForAccess } from "./ofd-metadata.js"
import type { FsContext, FsContextTable } from "./process-table.js"
import type { PinWordRegistry } from "./slot-table.js"
import type { StageFileAction, StagePreopenSpec } from "./stage-context.js"
import {
  openInStagedNamespace,
  StageGuestFdFlag,
  type StagedOpenResult,
  type StagedVirtualOfdMeta,
  type StageGuestFdSpec,
} from "./staged-open.js"

// The descriptors a staged successor's `open` file actions and preopens install, before its image
// runs: what each path names, under the staged root's authority, with the rights the action asks.

/** Parks a staged open that must wait for a FIFO's peer, and returns the signal that cancels it. */
export type SuspendStage = (child: FsContext, parent: FsContext) => AbortSignal

/** The state one staging run's file actions share. */
export interface StageRunState {
  readonly parent: FsContext
  readonly suspend?: SuspendStage
  readonly guestFds: Map<number, StageGuestFdSpec>
  readonly virtualOfds: Map<bigint, StagedVirtualOfdMeta>
  readonly wasiRightsByKfd: Map<number, AliasRightsPair>
  readonly hasMachineId: boolean
}

/** The hooks every description a staged open creates reports to. */
interface StageOfdOwner {
  readonly pinRegistry: PinWordRegistry | undefined
  readonly onLastFdClosed: ((drop: LastRefDrop) => void) | undefined
  readonly onLastRef: ((drop: LastRefDrop) => void) | undefined
}

/** What staged opens use of the process table that runs them. */
export interface StageOpenHost {
  readonly openWithContent: import("./process-table-options.js").FsContextTableOptions["openWithContent"]
  readonly table: FsContextTable
  readonly engine: VfsEngine
  readonly ofdOwner: StageOfdOwner
}

/** Refuses a staged action's root descriptor unless it is the filesystem root with stat rights. */
export function requireStageRootAuthority(
  engine: VfsEngine,
  staged: FsContext,
  rootFd: number | undefined,
): void {
  if (rootFd === undefined) return
  const entry = staged.fds.get(rootFd)
  if (!entry || entry.ofd.isClosed || entry.ofd.resource.kind !== OfdResourceKind.VFS) {
    throw new VfsErrnoError(Errno.EACCES, `Root preopen descriptor ${rootFd} is not open`)
  }
  if ((entry.rights & FD_RIGHT_STAT) === 0n) {
    throw new VfsErrnoError(Errno.EACCES, "Root preopen lacks stat authority")
  }
  const file = entry.ofd.resource.file
  if (!engine.isRootDirectory(file.mountId, file.inode)) {
    throw new VfsErrnoError(Errno.EACCES, "Root preopen does not name the filesystem root")
  }
}

/** Apply a staged `open` action: install what its path names at the action's target number. */
export async function applyStageOpen(
  host: StageOpenHost,
  staged: FsContext,
  action: Extract<StageFileAction, { readonly kind: "open" }>,
  runState: StageRunState,
): Promise<void> {
  if (
    !Number.isInteger(action.targetFd) ||
    action.targetFd < 0 ||
    action.targetFd >= MAX_OPEN_FDS_PER_PROCESS
  ) {
    throw new VfsErrnoError(Errno.EBADF, `Invalid target descriptor ${action.targetFd}`)
  }
  requireStageRootAuthority(host.engine, staged, action.rootFd)
  const rootCap =
    action.rootFd === undefined
      ? RIGHTS_ALL | RIGHTS_SET_MODE
      : staged.fds.require(action.rootFd).grant.inheriting
  // Every staged open closes its kernel target before lookup. Only exact
  // actions also have a guest number to hide from aliases such as /dev/fd/N.
  if (action.guestFd !== undefined) runState.guestFds.delete(action.guestFd)
  staged.fds.closeIfCurrent(action.targetFd)
  runState.wasiRightsByKfd.delete(action.targetFd)
  const requestedRights = action.rights ?? openRightsForAccess(action.options.access)
  const allowFifo = runState.suspend !== undefined
  const suspend = () =>
    staged.continuation?.cancel.signal ?? runState.suspend?.(staged, runState.parent)
  const open = <T>(attempt: () => Promise<T>) =>
    host.openWithContent ? host.openWithContent(attempt, suspend) : attempt()
  const defaultWasi = openRequestedWasiRights(action.options.access, RIGHTS_ALL | RIGHTS_SET_MODE)
  const wasiRightsBase = action.wasiRightsBase ?? defaultWasi.base
  const wasiRightsInheriting = action.wasiRightsInheriting ?? defaultWasi.inheriting
  let ofd: CanonicalOfd
  let rights = requestedRights
  let retain = false
  let finalWasiRights: AliasRightsPair | undefined
  if (action.options.access === OpenAccess.PATH) {
    const opened = await openStagePathOnly(host, staged, action, {
      base: wasiRightsBase,
      inheriting: wasiRightsInheriting,
    })
    ofd = opened.ofd
    rights = opened.rights
    finalWasiRights = { base: opened.wasiRightsBase, inheriting: opened.wasiRightsInheriting }
  } else if (action.rootFd !== undefined) {
    const opened = await host.table.withCwdRef(staged.contextKey, (cwd) =>
      open(() =>
        openInStagedNamespace(
          {
            engine: host.engine,
            caller: staged.caller,
            cwd,
            fds: staged.fds,
            guestFds: runState.guestFds,
            virtualOfds: runState.virtualOfds,
            hasMachineId: runState.hasMachineId,
            ...host.ofdOwner,
          },
          {
            path: action.path,
            options: action.options,
            nonBlock: action.nonBlock,
            rights: requestedRights,
            wasiRightsBase,
            wasiRightsInheriting,
          },
          allowFifo,
        ),
      ),
    )
    if ("fifo" in opened)
      return installStageFifo(host, staged, runState, action, opened.fifo, rootCap)
    ofd = opened.ofd
    rights = opened.rights
    retain = opened.retain
    finalWasiRights = { base: opened.wasiRightsBase, inheriting: opened.wasiRightsInheriting }
  } else {
    const file = await host.table.withCwdRef(staged.contextKey, (cwd) =>
      open(() =>
        host.engine.openPath(
          encodeBytePath(action.path),
          allowFifo ? { ...action.options, fifo: true } : action.options,
          staged.caller,
          cwd,
        ),
      ),
    )
    if (file.fifo) return installStageFifo(host, staged, runState, action, file, rootCap)
    ofd = new CanonicalOfd(
      { kind: "vfs", file },
      {
        nonBlock: action.nonBlock,
        ...host.ofdOwner,
      },
    )
  }
  try {
    if (!staged.alive) {
      throw new VfsErrnoError(
        Errno.ESRCH,
        `Staged process ${staged.contextKey} retired during open`,
      )
    }
    staged.fds.requireBelowLimit(action.guestFd ?? action.targetFd)
    staged.fds.installAt(action.targetFd, ofd, {
      cloexec: action.cloexec,
      rights,
      retain,
    })
    if (finalWasiRights) runState.wasiRightsByKfd.set(action.targetFd, finalWasiRights)
    else runState.wasiRightsByKfd.delete(action.targetFd)
    bindStageGuestFd(runState, action, finalWasiRights ?? { base: wasiRightsBase, inheriting: 0n })
  } catch (err) {
    if (!retain) await ofd.drop().catch(() => {})
    throw err
  }
}

/**
 * A path-only action opens what its path names, as `openat(O_PATH)` does: the engine's walk
 * from the staged root or working directory, no virtual alias of the staged namespace
 * (`/dev/null`, a descriptor name, a synthetic `/etc` file) and no driver.
 */
async function openStagePathOnly(
  host: StageOpenHost,
  staged: FsContext,
  action: Extract<StageFileAction, { readonly kind: "open" }>,
  wasiRights: AliasRightsPair,
): Promise<StagedOpenResult> {
  const file = await host.table.withCwdRef(staged.contextKey, (cwd) =>
    host.engine.openPath(encodeBytePath(action.path), action.options, staged.caller, cwd),
  )
  const ofd = new CanonicalOfd(openedResource(file), host.ofdOwner)
  const pathRights = openRightsForAccess(OpenAccess.PATH)
  return {
    ofd,
    rights: (action.rights ?? pathRights) & pathRights,
    retain: false,
    wasiRightsBase: wasiRights.base,
    wasiRightsInheriting: file.directory ? wasiRights.inheriting : 0n,
  }
}

/** Record the guest number an exact action binds to the descriptor it installed. */
function bindStageGuestFd(
  state: StageRunState,
  action: Extract<StageFileAction, { readonly kind: "open" }>,
  grant: AliasRightsPair,
): void {
  if (action.guestFd === undefined) return
  state.guestFds.set(action.guestFd, {
    guestFd: action.guestFd,
    flags: StageGuestFdFlag.IS_VFS,
    ref: action.targetFd,
    rightsBase: grant.base,
    rightsInheriting: grant.inheriting,
  })
}

/** Install a FIFO end once its peer arrives, parking the staging run meanwhile. */
async function installStageFifo(
  host: StageOpenHost,
  staged: FsContext,
  state: StageRunState,
  action: Extract<StageFileAction, { readonly kind: "open" }>,
  file: VfsOpenFile,
  rootCap: bigint,
): Promise<void> {
  const { parent } = state
  let signal: AbortSignal
  try {
    signal = staged.continuation?.cancel.signal ?? state.suspend!(staged, parent)
  } catch (error) {
    await file.close({ skipPosixRelease: true }).catch(() => {})
    throw error
  }
  const requested = openRequestedWasiRights(action.options.access, rootCap)
  const rights = action.rights ?? openRightsForAccess(action.options.access)
  const base = rights === 0n ? 0n : requested.base & (action.wasiRightsBase ?? requested.base)
  const fd = await installFifo(host.table, {
    file,
    contextKey: parent.contextKey,
    options: action.options,
    nonBlock: action.nonBlock,
    cloexec: action.cloexec,
    signal,
    authorize: () => ({ base, inheriting: 0n }),
    commit(ofd, options) {
      if (!staged.alive || !parent.alive) throw new VfsErrnoError(Errno.ESRCH)
      staged.fds.requireBelowLimit(action.guestFd ?? action.targetFd)
      return staged.fds.installAt(action.targetFd, ofd, {
        ...options,
        rights: options.rights! & rights,
      })
    },
  })
  const { grant } = staged.fds.require(fd)
  state.wasiRightsByKfd.set(fd, grant)
  bindStageGuestFd(state, action, grant)
}

/** Open each preopen directory and install it at the lowest free number from its minimum. */
export async function installStagePreopens(
  host: StageOpenHost,
  staged: FsContext,
  preopens: readonly StagePreopenSpec[],
): Promise<number[]> {
  const fds: number[] = []
  for (let i = 0; i < preopens.length; i++) {
    const spec = preopens[i]!
    const file = await host.table.withCwdRef(staged.contextKey, (cwd) =>
      host.engine.openPath(
        encodeBytePath(spec.path),
        { access: OpenAccess.READ, directory: true },
        staged.caller,
        cwd,
      ),
    )
    const ofd = new CanonicalOfd({ kind: "vfs", file }, host.ofdOwner)
    try {
      if (!staged.alive) {
        throw new VfsErrnoError(
          Errno.ESRCH,
          `Staged process ${staged.contextKey} retired during preopen install`,
        )
      }
      const fd = staged.fds.install(ofd, {
        minFd: spec.minFd ?? 3,
        cloexec: false,
        rights: spec.rights,
      })
      fds.push(fd)
    } catch (err) {
      await ofd.drop().catch(() => {})
      throw err
    }
  }
  return fds
}
