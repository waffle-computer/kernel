export { images as workspaces, joinWorkspace, shareTerminal } from "./kernel/page/api/index.js"
export type { ImagesApi as WorkspacesApi } from "./kernel/page/types/images.js"
export {
  PresenceRole,
  PresenceWait,
  type GrantFollower,
  type JoinWorkspace,
  type JoinWorkspaceOptions,
  type JsonValue,
  type LeaderLease,
  type LeaderRuntime,
  type PresenceStartup,
  type PresenceState,
  type RemoteTerminal,
  type RuntimeView,
  type SharedTerminal,
  type SharedTerminalLocal,
  type ShareTerminal,
  type ShareTerminalOptions,
  type TerminalCheckpoint,
  type TerminalCheckpointProvider,
  type TerminalFrame,
  type TerminalPosition,
  type TerminalGrant,
  type ViewGrants,
  type WorkspacePresence,
} from "./kernel/page/types/tabs.js"
export type { OperationId, OperationReceipt } from "./kernel/page/types/rooted.js"
export type { ResolvedEntry } from "./kernel/page/types/files.js"
export { StorageUnavailableError, UnsupportedFormatError, VfsError } from "./vfs/runtime-error.js"
export { Errno, VfsErrnoError, type ErrnoCode } from "./vfs/errno.js"
