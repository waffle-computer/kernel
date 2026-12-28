export { BootOutcomeKind, PowerAction } from "./core/control/boot-types.js"
export { RuntimeAvailabilityState, type RuntimeAvailability } from "./core/control/page-owner.js"
export { RuntimeFileError, RuntimeFileFailure } from "./core/control/runtime-file-error.js"
export {
  createRuntime,
  images,
  NotBuiltYet,
  probeRuntimeSupport,
  runtimeAvailability,
} from "./kernel/page/api/index.js"
export type { Runtime, RuntimeOptions } from "./runtime.js"
export type { RuntimeSupport, RuntimeSupportOptions } from "./support.js"
export type { WorkerSource } from "./browser/worker/source.js"

export { Errno, VfsErrnoError, type ErrnoCode } from "./vfs/errno.js"
export {
  OwnerLossReason,
  StorageUnavailableError,
  UnsupportedFormatError,
  VfsError,
  VfsErrorCode,
  type OwnerLoss,
  type StorageErrorDetail,
} from "./vfs/runtime-error.js"
export { RuntimeStartupStage } from "./vfs/shared/startup-stage.js"
export {
  DurableWriteError,
  FileSizeLimitError,
  SharedFilesystemStatus,
  type ChangesLostError,
  type DirectoryHandleLease,
  type DurableWriteReceipt,
  type Entry,
  type EntryMetadata,
  type EntryStat,
  type FilesystemWatchHandle,
  type FilesystemWatchOptions,
  type LazyPathMaterializer,
  type LazyPathRegistration,
  type LazyPathSpec,
  type LeafEntry,
  type PathStat,
  type ReadFileOptions,
  type ReadRect,
  type ReadRectsRequest,
  type RemoveCondition,
  type ResolvedEntry,
  type RuntimeFilesystem,
  type RuntimeStartupObserver,
  type SharedFilesystemOptions,
  type SharedFilesystemState,
  type SharedFilesystemStateObserver,
  type StatOptions,
  type StorageKind,
  type VfsDescriptor,
  // `runtime.filesystem.watch` batches; `WatchBatch` is `RootedFilesystem.watch`'s.
  type WatchBatch as FilesystemWatchBatch,
  type WatchEvent as FilesystemWatchEvent,
  type WriteFileOptions,
} from "./kernel/page/types/files.js"
export { VfsReadRectsClient } from "./vfs/worker/read-rects-port.js"
export type {
  FilesystemRuntimeOptions,
  MountId,
  MountInfo,
  MountManager,
  MountSpec,
  MountType,
  WorkspaceOwnershipOptions,
} from "./kernel/page/types/mounts.js"
export type {
  PendingFile,
  PendingHandler,
  PendingIdentity,
  PendingOptions,
} from "./kernel/page/types/pending.js"
export type {
  BytePath,
  CommitReceipt,
  CompletePublishOptions,
  ContentVersion,
  DirectoryEntry,
  Durability,
  DurableReceipt,
  EntryCondition,
  EntryVersion,
  FileIdentity,
  FileStage,
  InodeId,
  InodeStat,
  InodeVersion,
  LockRequest,
  MetadataVersion,
  NamespaceVersion,
  NodeKind,
  OpenFile,
  OpenOptions,
  OperationId,
  OperationReceipt,
  // What `RootedFilesystem.stat` returns; the root `PathStat` is `runtime.filesystem.stat`'s.
  PathStat as VfsPathStat,
  Publication,
  PublishOptions,
  ReconcileResult,
  ReplaceContentOptions,
  RevisionReader,
  RootedFilesystem,
  RootOptions,
  SymlinkPublishOptions,
  SyncResult,
  UnlinkOptions,
  VolatileBarrier,
  VolumeId,
  WatchBatch,
  WatchChange,
} from "./kernel/page/types/rooted.js"

export type { BootedSystem, BootOptions, BootOutcome } from "./kernel/page/types/boot.js"
export type {
  CommandOutput,
  CommandOutputOptions,
  CommandResult,
  RunningCommand,
  SpawnCommandOptions,
} from "./kernel/page/types/commands.js"
export type { CommandLeaderExit } from "./proc/types.js"
export type {
  AdapterOptions,
  ConnectedProgram,
  ProgramHandle,
  ProgramLoadState,
  ProgramMode,
  ProgramsOptions,
  ProgramState,
  RuntimePrograms,
} from "./kernel/page/types/programs.js"
export type { PreparedReceipt } from "./core/wasi/prepared-receipt.js"
export type { MemoryGroupPolicyOptions } from "./group/state.js"
export type {
  BootedTerminal,
  BootedTerminalReady,
  OpenTerminalOptions,
  RuntimeTerminal,
} from "./kernel/page/types/terminals.js"
export {
  RuntimeNetworkLookupError,
  type LocalSocketEvent,
  type LocalSocketRequest,
  type RuntimeLocalListener,
  type RuntimeNetwork,
  type RuntimeNetworkListener,
  type RuntimeNetworkListenerHandle,
  type RuntimeNetworkListenerOwner,
  type RuntimeNetworkListenerRoute,
  type RuntimeNetworkLookupErrorCode,
  type RuntimeNetworkLookupOptions,
  type RuntimeNetworkLookupResult,
} from "./kernel/page/types/network.js"
export type {
  JsonValue,
  RemoteTerminal,
  RuntimeView,
  SharedTerminal,
  SharedTerminalLocal,
  SurfaceView,
  TerminalCheckpoint,
  TerminalCheckpointProvider,
  TerminalFrame,
  TerminalPosition,
  TerminalGrant,
} from "./kernel/page/types/tabs.js"

export { DisplayShmError, DisplayShmErrorCode } from "./browser/display/protocol.js"
export type { DisplayPackedRect, DisplayRect } from "./browser/display/protocol.js"
export type { DisplayGpuBinding } from "./browser/display/gpu-bindings.js"
export type {
  ShmBatch,
  ShmChange,
  ShmImage,
  ShmOutput,
  ShmPlacement,
  ShmTarget,
} from "./browser/display/shm-output.js"
export type {
  DisplayGpuClient,
  DisplayGroupSurfaceUpdate,
  DisplayPixelFormat,
  DisplayRevisionCommit,
  DisplayShmFrame,
  DisplaySinkRebindResult,
  DisplaySurface,
  DisplaySurfaceOptions,
  GraphicsSession,
  RuntimeDisplay,
} from "./browser/display/owner.js"
export type {
  AudioContextStateName,
  AudioGrant,
  AudioGrantOptions,
  AudioResumeOptions,
  AudioSession,
  RuntimeAudio,
} from "./browser/audio/protocol.js"
export type {
  MediaGrant,
  MediaGrantOptions,
  MediaSession,
  RuntimeMedia,
} from "./browser/media/owner.js"

export {
  bytes,
  pages,
  declareSharedMemoryPlatform,
  SharedMemoryAdmissionError,
} from "./memory/reservations.js"
export { declareModuleMemory, type MemoryDeclaration } from "./memory/declarations.js"
export type {
  ReservedBytes,
  WasmPages,
  CountedKinds,
  SharedMemoryPlatform,
  SharedMemoryDeclaration,
  SharedMemorySnapshot,
  SharedMemoryRefusal,
  ProcessPlan,
  ProcessGuestPlan,
} from "./memory/reservations.js"
