/**
 * The only way to the kernel's core: the tables that all Workers share, the file store in them, and the calls that work on
 * both under one lock. All other code imports it from here and never past this file.
 */
export { ENXIO } from "./core-ts/abi/wire.ts"
export { movesAtPlace } from "./core-ts/combined/at-place.ts"
export { CombinedCalls, type FileCalls, type Lifecycle } from "./core-ts/combined/calls.ts"
export { SIGNATURES, fiveCalls } from "./core-ts/combined/core/five.ts"
export { Device, FileSystem } from "./core-ts/combined/devices.ts"
export { Files } from "./core-ts/combined/files.ts"
export { holding } from "./core-ts/combined/holding.ts"
export {
  alarmOf,
  type AlarmSetting,
  readAlarm,
  setAlarm,
} from "./core-ts/combined/kernel/alarms.ts"
export {
  Start,
  appCount,
  appOf,
  endApp,
  hasBegun,
  isBeginning,
  startLocked,
} from "./core-ts/combined/kernel/apps.ts"
export {
  codeOf,
  notStarted,
  startErrnoOf,
  valueOf,
} from "./core-ts/combined/kernel/child-status.ts"
export { Over, programsLeft } from "./core-ts/combined/kernel/first.ts"
export { BrokenTable, unlessTold } from "./core/broken-tables.ts"
export {
  type BellOf,
  Condemned,
  type FileType as KernelFileType,
  type JobRequest,
  Kernel,
  MaskChange,
  type MemoryLimits,
  type MemoryNeeds,
  type MemoryRoom,
  type MemoryRow,
  Ready,
  WaitFor,
  WaitResult,
} from "./core-ts/combined/kernel/kernel.ts"
export {
  Access,
  DISK_OWNER,
  Doing,
  Errno,
  F,
  FD_CLOEXEC,
  FD_PREOPEN,
  FILE_ACCESS,
  FILE_BASE,
  FILE_FLAGS,
  FILE_PATH_ONLY,
  FileKind,
  G,
  HOME,
  I,
  Job,
  LANES,
  LEAVING,
  MAX_PROGRAMS,
  MAX_SIGNAL,
  MAX_TERMINALS,
  MAX_MEMORIES,
  MemoryState,
  MAX_WORKERS,
  NO_BIRTH,
  NONE,
  P,
  PAGE_OWNER,
  PIPE_BASE,
  PIPE_BUF,
  PROC_BASE,
  ProcState,
  Signal,
  T,
  THREAD_OVER,
  USER,
  WOULD_BLOCK,
  exited,
  signaled,
  wasSignaled,
} from "./core-ts/combined/kernel/layout.ts"
export {
  type KernelLayout,
  type Sizes,
  kernelLayout,
  newMemory,
} from "./core-ts/combined/kernel/memory.ts"
export { type AddedImport, FINISH_OPEN, modules } from "./core-ts/combined/modules.ts"
export {
  chmodOpen,
  fchdir,
  pendingSignals,
  renumber,
  setPathTimes,
  truncatePath,
} from "./core-ts/combined/more-calls.ts"
export {
  ForRoom,
  type Preparing,
  type Rounds,
  Task,
  type ThreadEntry,
} from "./core-ts/combined/task.ts"
export {
  keyOf,
  type ProgramFacts,
  ProgramFiles,
  versionOf,
} from "./core-ts/combined/program-files.ts"
export { NO_PROGRAM, NO_THREAD, Unfinished } from "./core-ts/combined/unfinished.ts"
export { Changes, type Copy } from "./core-ts/files/src/shared/changes.ts"
export { checksum } from "./core-ts/files/src/shared/checksum.ts"
export {
  failForGood,
  isDirty,
  isInDoubt,
  isSaved,
  loseDisk,
  type Room,
  RoomKind,
} from "./core-ts/files/src/shared/disk-state.ts"
export {
  DIRECT_PAGES,
  DentryField,
  DentryFlag,
  DiskHold,
  DiskState,
  Durable,
  END,
  FIRST_COOKIE,
  FIRST_VOLUME,
  FileState,
  Head,
  InodeField,
  LOAD_NAMES,
  LOAD_ROOM,
  type Layout,
  LoadField,
  LoadState,
  LossState,
  MEMORY_PAGES,
  MEMORY_SHARE,
  MountField,
  MountState,
  NAME_LENGTH,
  NO_CUT,
  PAGE,
  PAGE_WORDS,
  ROOM_TRIES,
  SYSTEM_PAGES,
  fileAt,
} from "./core-ts/files/src/shared/layout.ts"
export {
  LockTaken,
  type Settled,
  SharedLock,
  type UnderLock,
} from "./core-ts/files/src/shared/lock.ts"
export { FROM_ELSEWHERE, type Outside, OUTSIDE } from "./core-ts/files/src/shared/lookup.ts"
export { MemoryPages } from "./core-ts/files/src/shared/memory-pages.ts"
export { MemoryPlaces } from "./core-ts/files/src/shared/memory-places.ts"
export { mountRow, volumesOf } from "./core-ts/files/src/shared/mounts.ts"
export { NameCache } from "./core-ts/files/src/shared/names.ts"
export { PageCache } from "./core-ts/files/src/shared/page-cache.ts"
export {
  type Changes as RecordSink,
  PlacedRun,
  Record,
  Saved,
  SavedName,
  TIME_WORDS,
  TYPE_SHIFT,
  Words,
  eachRecord,
  putInode,
} from "./core-ts/files/src/shared/records.ts"
export { type PageLoader, SharedStore } from "./core-ts/files/src/shared/shared-store.ts"
export { nextTurn, sleep } from "./core-ts/files/src/shared/sleep.ts"
export { Change } from "./core-ts/files/src/shared/witness.ts"
export {
  type DirSink,
  Errno as StoreErrno,
  FileType,
  OpenFlag,
  ROOT_INO,
  SOURCE_WORDS,
  type Stat as StoreStat,
  Time,
  newStat,
} from "./core-ts/files/src/store.ts"
export type { Around, Beside, CoreModules, Joined, RustCore } from "./core/core.ts"
export { coreFrom, diskFrom, type DiskParts, LaneCore } from "./core/core-from.ts"
export { formatFiles, putRoot, ROOT_MODE } from "./core/new-files.ts"
export { type BytesOf, type CoreSource, wordsOf } from "./core/source.ts"
export type { ProcessInRust } from "./core/process-in-rust.ts"
export type { PageInRust } from "./core/page-in-rust.ts"
export type { LaneCore as LanesInRust } from "./core/lane-core.ts"
export type { FileFacts, FilesInRust } from "./core/files-in-rust.ts"
export type { PageFilesInRust } from "./core/page-files-in-rust.ts"
export type { Patient, Refused } from "./core/lists-in-rust.ts"
export type { WatchesInRust } from "./core/watches-in-rust.ts"
export type { EventsInRust } from "./core/events-in-rust.ts"
export type { QuestionsInRust } from "./core/questions-in-rust.ts"
export { ActsAs, Answer, PathHow } from "./core/shared-numbers.ts"
export {
  MAX_MEMORY_OBJECTS,
  MEMORY_OBJECT_BASE,
  MemoryObjectKind,
  MemoryPart,
} from "./core/regions.ts"
export type { Facts as FileDetails } from "./core/facts-in-rust.ts"
export { FactsText } from "./core/facts.ts"
export type { AskedPath, Beside as SaidBeside } from "./core/page.ts"
export { LONGEST_PATH } from "./core/area.ts"
export { TIME_UNITS } from "./core/long-times.ts"
export type { PipesInRust } from "./core/pipes-in-rust.ts"
export type { PipePair } from "./core/host-calls.ts"
export type { RangeRequest } from "./core/locks-in-rust.ts"
export type { TerminalsInRust } from "./core/terminals-in-rust.ts"
export { Waiter } from "./core-ts/late/askings.ts"
export { Proc } from "./core-ts/late/proc.ts"
export { processors } from "./core-ts/late/processors.ts"
export { type Question } from "./core-ts/late/questions.ts"
export { type MountOptions, Volumes } from "./core-ts/late/volumes.ts"
export { Ctl, EpollBit, type Epolls } from "./core-ts/terminals/kernel/epoll.ts"
export { Kind } from "./core-ts/terminals/kernel/kinds.ts"
export { LockErrno, LockKind, LockMode, NO_END } from "./core-ts/terminals/kernel/locks.ts"
export {
  APP_BASE,
  App,
  INOTIFY_BASE,
  Inotify,
  MAX_SOCKETS,
  NETWORK_BASE,
  Network,
  Socket,
} from "./core-ts/terminals/kernel/rows.ts"
export {
  Domain,
  NetErrno,
  Option,
  Shut,
  SocketState,
  SocketType,
  type Sockets,
  newAddress,
  newReceived,
} from "./core-ts/terminals/kernel/sockets.ts"
export {
  Master,
  PTY_MAJOR,
  type Terminals,
  Y as TerminalRow,
} from "./core-ts/terminals/kernel/tty.ts"
export {
  Bit,
  EVENT_BYTES,
  Event,
  type FileWatches,
  InotifyState,
} from "./core-ts/terminals/kernel/watches.ts"
export { PTMX } from "./core-ts/terminals/terminal-calls.ts"
export { watchPath } from "./core-ts/terminals/watch-calls.ts"
