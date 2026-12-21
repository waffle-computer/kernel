export {
  runtimeAvailability,
  RuntimeAvailabilityState,
  type RuntimeAvailability,
} from "./core/control/page-owner.js"
export { BootOutcomeKind, createRuntime, PowerAction } from "./runtime.js"
export { connectRuntimeView } from "./vfs/public/view.js"
export { Errno, VfsErrnoError, type ErrnoCode } from "./vfs/errno.js"
export type { ReadRect, ReadRectsRequest } from "./vfs/shared/read-rects.js"
export { VfsReadRectsClient } from "./vfs/worker/read-rects-port.js"
export { MAX_BATCH_STAT_PATHS } from "./vfs/public/types.js"
export type {
  CompletePublishOptions,
  Durability,
  DurableReceipt,
  EntryCondition,
  FileStage,
  JsonValue,
  MountManager,
  MountSpec,
  OpenFile,
  OperationId,
  OperationReceipt,
  Publication,
  PublishOptions,
  ReconcileResult,
  RemoteTerminal,
  ReplaceContentOptions,
  RetirementReceipt,
  RevisionReader,
  RootedFilesystem,
  RuntimeView,
  RuntimeViewGrants,
  SealedTree,
  SharedTerminal,
  SharedTerminalLocal,
  StatManyOutcome,
  SurfaceCapability,
  SurfaceView,
  SymlinkPublishOptions,
  TerminalGrant,
  TreePublishOptions,
  TreeStage,
  WorkspaceId,
} from "./vfs/public/types.js"
export type {
  BytePath,
  CommitReceipt,
  ContentVersion,
  DescriptionAccess,
  DirectoryEntry,
  EntryVersion,
  FileIdentity,
  InodeId,
  InodeStat,
  InodeVersion,
  LockRequest,
  MetadataVersion,
  MountId,
  MountInfo,
  MountType,
  NamespaceVersion,
  NodeKind,
  OpenOptions,
  // What `RootedFilesystem.stat` returns; the root `PathStat` is `runtime.filesystem.stat`'s.
  PathStat as VfsPathStat,
  PendingIdentity,
  PendingOptions,
  PendingFile,
  PendingHandler,
  RootOptions,
  SyncResult,
  UnlinkOptions,
  VolatileBarrier,
  VolumeId,
  WatchBatch,
  WatchChange,
} from "./vfs/types.js"
// `runtime.filesystem.watch` batches; `WatchBatch` is `RootedFilesystem.watch`'s.
export type {
  WatchBatch as FilesystemWatchBatch,
  WatchEvent as FilesystemWatchEvent,
} from "./core/filesystem.js"
export { probeRuntimeSupport, type RuntimeSupport, type RuntimeSupportOptions } from "./support.js"
export { RuntimeNetworkLookupError } from "./runtime.js"
export {
  DurableWriteError,
  FileSizeLimitError,
  UnsupportedFormatError,
  getVfsDescriptor,
  OwnerLossReason,
  RuntimeStartupStage,
  VfsError,
  VfsErrorCode,
  type DurableWriteReceipt,
  type FilesystemWatchHandle,
  type FilesystemWatchOptions,
  type OwnerLoss,
  type ReadFileOptions,
  type StorageErrorDetail,
  type VfsDescriptor,
  type WriteFileOptions,
} from "./vfs/runtime-bridge.js"
export type {
  SharedFilesystemOptions,
  SharedFilesystemState,
  SharedFilesystemStatus,
  SharedFilesystemStateObserver,
  StorageKind,
  RemoveCondition,
  StatOptions,
  PathStat,
  LazyPathSpec,
  LazyPathRegistration,
  LazyPathMaterializer,
} from "./browser/shared-fs.js"
export type {
  RuntimeNetworkListener,
  RuntimeNetworkListenerHandle,
  RuntimeNetworkListenerOwner,
  RuntimeNetworkListenerRoute,
  RuntimeNetworkProcessOwner,
} from "./browser/net/listeners.js"
export { DisplayShmError, DisplayShmErrorCode } from "./browser/display/protocol.js"
export type {
  RuntimeLocalListener,
  LocalSocketRequest,
  LocalSocketEvent,
} from "./browser/net/local-listener.js"
export type {
  Runtime,
  RuntimeTerminal,
  BootedTerminal,
  BootedTerminalReady,
  BootOptions,
  BootOutcome,
  BootedSystem,
  OpenTerminalOptions,
  RuntimeDisplay,
  GraphicsSession,
  DisplayGpuBinding,
  DisplayGraphicsGrant,
  DisplayGpuClient,
  DisplaySinkRebindResult,
  DisplaySurface,
  DisplaySurfaceOptions,
  DisplayGroupSurfaceUpdate,
  DisplayRevisionCommit,
  DisplayPixelFormat,
  DisplayShmFrame,
  DisplayRect,
  DisplayPackedRect,
  ShmBatch,
  ShmChange,
  ShmImage,
  ShmOutput,
  ShmPlacement,
  ShmTarget,
  PreparedReceipt,
  RuntimeOptions,
  RuntimeNetwork,
  RuntimeNetworkHelper,
  RuntimeNetworkPathScope,
  RuntimeNetworkLookupErrorCode,
  RuntimeNetworkLookupOptions,
  RuntimeNetworkLookupResult,
  RuntimeFilesystem,
  ProcessService,
  WorkerMemoryObservation,
  ProcessStartState,
  ProcessStartStep,
  OperationDiagnostics,
  OperationImage,
  OperationPhase,
  OperationResult,
  OperationSummary,
  ProgramLoadState,
  RuntimeHostIdentity,
  RuntimeProcessIdentity,
  ProcessAdmissionEvent,
  ProcessAdmissionObserver,
  RuntimeStartupObserver,
  MemoryGroupPolicyOptions,
  WorkerSource,
  SpawnCommandOptions,
  RunningCommand,
  CommandResult,
} from "./runtime.js"

export type {
  RuntimePrograms,
  ProgramHandle,
  ProgramState,
  ProgramMode,
  ProgramsOptions,
} from "./programs/collection.js"

export type { CommandOutputOptions } from "./proc/start-command.js"
export type { CommandLeaderExit } from "./proc/types.js"
export { CommandStdioError } from "./proc/command.js"
export type {
  HostCommand,
  HostCommandDefinition,
  HostCommandContext,
  CommandInput,
  CommandOutput,
  ProcessQuery,
  CommandProcessRow,
  SignalSend,
  DelegatedSignals,
} from "./proc/command.js"
export type { CommandProcessContext } from "./proc/types.js"

export type { SignalDelegation } from "./programs/index.js"

export {
  bytes,
  pages,
  declareSharedMemoryPlatform,
  SharedMemoryAdmissionError,
  declareModuleMemory,
} from "./memory/index.js"
export type {
  ReservedBytes,
  WasmPages,
  CountedKinds,
  SharedMemoryPlatform,
  SharedMemoryDeclaration,
  SharedMemorySnapshot,
  SharedMemoryRefusal,
  MemoryDeclaration,
  ProcessPlan,
  ProcessGuestPlan,
} from "./memory/index.js"
