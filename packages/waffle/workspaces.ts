export { createBrowserWorkspacesApi, workspaces } from "./vfs/public/browser-workspaces.js"
export { MAX_WORKSPACE_METADATA_BYTES } from "./vfs/public/workspace-metadata.js"
export {
  joinWorkspace,
  PresenceRole,
  PresenceWait,
  type JoinWorkspaceOptions,
  type LeaderLease,
  type LeaderRuntime,
  type PresenceStartup,
  type PresenceState,
  type WorkspacePresence,
} from "./vfs/ownership/presence.js"
export type { GrantFollower } from "./vfs/ownership/presence-views.js"
export { shareTerminal, type ShareTerminalOptions } from "./vfs/ownership/terminal-share.js"
export type { ViewGrants } from "./vfs/ownership/view-registry.js"
export {
  createWorkspacesApi,
  type AcquiredVolumeLease,
  type DraftWorkspaceSession,
  type VolumeLeaseProvider,
  type WorkspaceCatalogListing,
  type WorkspaceCatalogStore,
  type WorkspaceRemover,
  type WorkspacesBackendDeps,
} from "./vfs/public/workspaces.js"
export { MAX_BATCH_STAT_PATHS } from "./vfs/public/types.js"
export type {
  ArchiveLimits,
  CompletePublishOptions,
  JsonValue,
  OperationId,
  RemoteTerminal,
  RuntimeView,
  OperationReceipt,
  StatManyOutcome,
  WorkspaceId,
  WorkspaceInfo,
  WorkspaceListing,
  WorkspaceMetadata,
  WorkspaceReadOptions,
  WorkspaceRemovalResult,
  SharedTerminal,
  SharedTerminalLocal,
  TerminalGrant,
  WorkspaceSession,
  WorkspacesApi,
} from "./vfs/public/types.js"
export { UnsupportedFormatError, VfsError } from "./vfs/runtime-bridge.js"
export { Errno, VfsErrnoError, type ErrnoCode } from "./vfs/errno.js"
// The storage contract a `createWorkspacesApi` backend implements.
export type {
  AppliedMutation,
  CallerContext,
  ContentRoot,
  DirectoryCursor,
  DirectoryPage,
  FilesystemDriver,
  InodeRecord,
  LookupResult,
  ParentLink,
  PreparedMutation,
  ReadlinkResult,
} from "./vfs/types.js"
export type { FilesystemUsage } from "./vfs/kernel/statfs.js"
export type { ArchiveMetadata } from "./vfs/archive/format.js"
export type { ResolvedEntry } from "./browser/shared-fs.js"
