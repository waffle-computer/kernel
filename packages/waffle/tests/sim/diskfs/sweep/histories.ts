import type { Override } from "../../simulator.ts"
import type { Command, Life } from "../disk-life.ts"
import type { HostInput } from "../host-suite.ts"
import type { VolumeInput } from "../volume-suite.ts"

/** One fixed run. Everything it does not name is the plainest choice: no faults and no delays. */
export interface History {
  readonly name: string
  /** Undefined for the check of a crashed disk, which every suite makes many times. */
  readonly run?: {
    readonly suite: "diskfs" | "diskfs-host"
    readonly input: VolumeInput | HostInput
    readonly picks: readonly Override[]
  }
}

/** The sizes that both programs choose from: 0, 300 or so, and more than a block. */
const Size = { NONE: 1, SMALL: 3, LARGE: 7 } as const

/** Later than any run here has requests to the disk. */
const NO_EARLY_CRASH = 400

type Numbers = readonly number[]

/** A number for the operation. */
const OpId = { NONE: [0], NEW: [1, 1], AGAIN: [1, 0] } as const satisfies Record<string, Numbers>

interface Saving {
  readonly durable?: boolean
  readonly op?: Numbers
}

/** What `RandomOperations` draws for one operation, in its order. The first 0 is no `empty`. */
const saving = ({ durable = true, op = OpId.NONE }: Saving): Numbers => [durable ? 0 : 1].concat(op)
const volume = {
  create: (name: number, isExclusive = true): Numbers =>
    [0, 0, 0, 1, 2, 1, 1].concat(isExclusive ? 0 : 1, name, 7),
  mkdir: (name: number): Numbers => [0, 0, 0, 0, 0, 1, 0, 0, name, 63],
  symlink: (name: number): Numbers => [0, 0, 0, 0, 0, 0, 1, name],
  write: (file: number, size: number, fill: number, isAppend = false): Numbers =>
    [0, 6, file, Size.NONE].concat(isAppend ? 0 : 1, size, fill),
  truncate: (file: number, size: number): Numbers => [0, 14, file, size],
  unlink: (name: number, directory = 0): Numbers => [0, 17, directory, 1, name],
  rmdir: (name: number): Numbers => [0, 17, 0, 0, name],
  rename: (from: number, to: number, toDirectory = 0): Numbers => [
    0,
    20,
    1,
    0,
    from,
    toDirectory,
    to,
    1,
    1,
  ],
  renameWithoutReplacing: (from: number, to: number): Numbers => [0, 20, 1, 0, from, 0, to, 0, 1],
  exchange: (from: number, to: number): Numbers => [0, 20, 1, 0, from, 0, to, 1, 0],
  link: (file: number, name: number): Numbers => [0, 23, file, 0, name],
  chmod: (inode: number, mode: number): Numbers => [0, 25, inode, 0, mode],
  setTimes: (inode: number, time: number): Numbers => [0, 25, inode, 1, time],
  openStage: [0, 27, 0] as Numbers,
  append: (stage: number, size: number, fill: number): Numbers => [0, 27, 1, stage, 0, size, fill],
  abort: (stage: number): Numbers => [0, 27, 1, stage, 2],
  commitStage: (stage: number, name: number, options: Saving = {}): Numbers =>
    [0, 27, 1, stage, 3, 0].concat(saving(options), name, 1),
  replaceFromStage: (stage: number, name: number, options: Saving = {}): Numbers =>
    [0, 27, 1, stage, 3, 0].concat(saving(options), name, 0),
  install: (name: number, size: number, fill: number, options: Saving = {}): Numbers =>
    [0, 30].concat(saving(options), 0, size, fill, name),
  replaceContent: (name: number, size: number, fill: number, options: Saving = {}): Numbers =>
    [0, 33].concat(saving(options), 0, size, fill, name),
  replaceSymlink: (name: number, options: Saving = {}): Numbers =>
    [0, 35, 0].concat(saving(options), 0, name),
  replaceSymlinkInPlace: (name: number): Numbers => [0, 35, 1, 0, name],
  publishTree: (name: number, isDurable = true): Numbers =>
    [0, 36, name, Size.SMALL, 9].concat(isDurable ? 0 : 1),
  unpublishTree: (name: number): Numbers => [0, 36, name],
  holdOpen: (file: number): Numbers => [0, 37, file],
  /** While something else is held already. */
  holdAnother: (file: number): Numbers => [0, 37, 1, file],
  releaseOpen: [0, 37, 0] as Numbers,
  collect: [0, 39] as Numbers,
  sync: [0, 40] as Numbers,
  empty: [1] as Numbers,
} as const

/** The same for the page. A path is a directory and a name. */
const page = {
  write: (name: number, size: number, fill: number): Numbers => [0, 0, name, size, fill, 1, 0, 0],
  writeAndSave: (name: number, size: number, fill: number): Numbers => [
    0,
    0,
    name,
    size,
    fill,
    1,
    1,
    Size.SMALL,
    1,
  ],
  save: (name: number, size: number, fill: number, isDurable = true): Numbers =>
    [5].concat(isDurable ? 0 : 1, 0, name, size, fill),
  replaceContent: (name: number, size: number, fill: number, isDurable = true): Numbers =>
    [11].concat(isDurable ? 0 : 1, 0, name, size, fill),
  stage: (name: number, size: number, fill: number, isDurable = true): Numbers =>
    [14].concat(isDurable ? 0 : 1, 1, size, fill, Size.SMALL, fill, 0, 0, name),
  abortStage: [14, 0, 0, Size.SMALL, 5, 1] as Numbers,
  mkdir: (isDeep: boolean, isRecursive: boolean): Numbers =>
    [17].concat(isDeep ? 1 : 0, isRecursive ? 0 : 1),
  rename: (from: number, to: number, toDirectory = 0): Numbers => [20, 0, from, toDirectory, to, 0],
  exchange: (from: number, to: number): Numbers => [20, 0, from, 0, to, 1],
  unlink: (name: number): Numbers => [23, 0, name],
  rmdir: (isDeep: boolean): Numbers => [26].concat(isDeep ? 0 : 1),
  link: (from: number, to: number): Numbers => [27, 0, from, 0, to],
  symlink: (name: number): Numbers => [28, 0, name],
  chmod: (name: number, mode: number): Numbers => [29, 0, name, mode],
  read: (name: number): Numbers => [30, 0, name],
} as const

/** One after the other. */
const inTurn = (steps: readonly Numbers[]): readonly Command[] =>
  steps.map((numbers) => ({ numbers, waits: true }))

/** All at once, after everything before them. */
const together = (steps: readonly Numbers[]): readonly Command[] =>
  steps.map((numbers, index) => ({ numbers, waits: index === 0 }))

const oneLife = (commands: readonly Command[]): readonly Life[] => [
  { commands, crashAt: NO_EARLY_CRASH },
]

const onVolume = (
  name: string,
  commands: readonly Command[],
  picks: readonly Override[] = [],
): History => ({
  name,
  run: {
    suite: "diskfs",
    input: { maxBlocks: 0, lives: oneLife(commands), empties: false },
    picks,
  },
})

/** Sync after the command with this index. */
const syncAfter = (index: number): Override => ({
  stream: "sync after change",
  at: index,
  choice: 1,
})

/** With a sync after every command, so that what an answer says is still true when it is saved. */
const savingEach = (name: string, commands: readonly Command[]): History =>
  onVolume(
    name,
    commands,
    commands.map((_, index) => syncAfter(index)),
  )

const onPage = (
  name: string,
  commands: readonly Command[],
  picks: readonly Override[] = [],
): History => ({
  name,
  run: { suite: "diskfs-host", input: { lives: oneLife(commands) }, picks },
})

/** Let the `at`th request of this kind fail with the `fault`th thing that can go wrong with it. */
const failing = (step: string, at: number, fault: number): readonly Override[] => [
  { stream: `swarm disk ${step}`, at: 0, choice: 1 },
  { stream: `buggify disk ${step}`, at, choice: 1 },
  { stream: `fault ${step}`, at: 0, choice: fault },
]

const { SMALL, LARGE, NONE } = Size

export const HISTORIES: readonly History[] = [
  { name: "a recovery" },
  savingEach(
    "names",
    inTurn([
      volume.create(0),
      volume.write(0, SMALL, 1),
      volume.sync,
      volume.create(0, false),
      volume.create(0),
      volume.mkdir(0),
      volume.symlink(1),
      volume.replaceSymlinkInPlace(1),
      volume.replaceSymlinkInPlace(4),
      volume.link(0, 2),
      volume.rename(2, 3, 1),
      volume.renameWithoutReplacing(0, 1),
      volume.exchange(0, 1),
      volume.unlink(4),
      volume.unlink(0),
      volume.rmdir(0),
      volume.rmdir(1),
      volume.mkdir(2),
      volume.rmdir(2),
      volume.unlink(3, 1),
      volume.rmdir(0),
      volume.sync,
    ]),
  ),
  savingEach(
    "files",
    inTurn([
      volume.create(0),
      volume.write(0, LARGE, 1),
      volume.sync,
      volume.write(0, NONE, 2),
      volume.write(0, SMALL, 3),
      volume.write(0, SMALL, 4, true),
      volume.truncate(0, SMALL),
      volume.truncate(0, LARGE),
      volume.chmod(0, 0o711),
      volume.chmod(1, 0o711),
      volume.setTimes(0, 9),
      volume.sync,
    ]),
  ),
  savingEach(
    "a file without a name",
    inTurn([
      volume.create(0),
      volume.write(0, SMALL, 1),
      volume.holdOpen(0),
      volume.holdAnother(0),
      volume.unlink(0),
      volume.releaseOpen,
      volume.write(0, SMALL, 5),
      volume.releaseOpen,
      volume.write(0, SMALL, 6),
      volume.collect,
      volume.sync,
    ]),
  ),
  savingEach(
    "publications",
    inTurn([
      volume.install(0, SMALL, 1, { op: OpId.NEW }),
      volume.install(0, SMALL, 1, { op: OpId.AGAIN }),
      volume.install(0, SMALL, 2, { op: OpId.AGAIN }),
      volume.install(0, LARGE, 3, { durable: false }),
      volume.replaceContent(0, SMALL, 4, { op: OpId.NEW }),
      volume.replaceContent(0, SMALL, 4, { op: OpId.AGAIN }),
      volume.replaceContent(0, LARGE, 5, { durable: false }),
      volume.replaceContent(4, SMALL, 5),
      volume.replaceSymlink(1, { op: OpId.NEW }),
      volume.replaceSymlink(1, { op: OpId.AGAIN }),
      volume.replaceSymlink(2, { durable: false }),
      volume.publishTree(0),
      volume.publishTree(1, false),
      volume.unpublishTree(0),
      volume.unpublishTree(1),
    ]),
  ),
  savingEach(
    "stages",
    inTurn([
      volume.openStage,
      volume.append(0, SMALL, 1),
      volume.append(0, LARGE, 2),
      volume.openStage,
      volume.commitStage(0, 0, { op: OpId.NEW }),
      volume.append(0, SMALL, 3),
      volume.replaceFromStage(0, 0),
      volume.openStage,
      volume.commitStage(0, 1, { durable: false }),
      volume.openStage,
      volume.append(0, SMALL, 4),
      volume.replaceFromStage(0, 1, { durable: false }),
      volume.openStage,
      volume.abort(0),
      volume.sync,
    ]),
  ),
  onVolume(
    "requests that overlap",
    inTurn([volume.create(0), volume.write(0, SMALL, 1)]).concat(
      together([
        volume.install(1, LARGE, 2),
        volume.create(2),
        volume.create(0),
        volume.rename(0, 3),
        volume.sync,
        volume.unlink(2),
        volume.install(4, SMALL, 3, { durable: false }),
      ]),
      together([volume.unlink(1), volume.sync, volume.write(0, SMALL, 5), volume.sync]),
    ),
  ),
  onVolume(
    "changes that share a commit",
    inTurn([
      volume.create(0),
      volume.write(0, SMALL, 1),
      volume.write(0, SMALL, 2, true),
      volume.chmod(0, 0o711),
      volume.rename(0, 1),
      volume.link(0, 2),
      volume.unlink(1),
      volume.install(2, SMALL, 3, { durable: false }),
      volume.sync,
    ]),
  ),
  onVolume(
    "an emptied volume",
    inTurn([
      volume.create(0),
      volume.mkdir(0),
      volume.holdOpen(0),
      volume.openStage,
      volume.publishTree(0),
      volume.empty,
    ]),
  ),
  {
    name: "a small volume",
    run: {
      suite: "diskfs",
      input: {
        maxBlocks: 200,
        lives: oneLife(inTurn([volume.create(0), volume.write(0, SMALL, 1), volume.sync])),
        empties: false,
      },
      picks: [],
    },
  },
  onVolume(
    "a lost root",
    inTurn([
      volume.create(0),
      volume.sync,
      volume.write(0, SMALL, 1),
      volume.install(1, SMALL, 2, { durable: false }),
      volume.sync,
      volume.holdOpen(0),
      volume.create(2),
      volume.unlink(0),
      volume.install(3, SMALL, 3),
      volume.collect,
      volume.sync,
    ]),
    // The format is the first root and the sync the second.
    failing("publish", 1, 3),
  ),
  onVolume(
    "a write that fails once",
    inTurn([
      volume.create(0),
      volume.sync,
      volume.write(0, SMALL, 1),
      volume.sync,
      volume.create(1),
      volume.unlink(4),
      volume.install(1, SMALL, 2),
      volume.create(2),
      volume.sync,
    ]),
    failing("write", 12, 0),
  ),
  onVolume(
    "a disk that is full once",
    inTurn([
      volume.create(0),
      volume.sync,
      volume.write(0, LARGE, 1),
      volume.sync,
      volume.create(1),
      volume.unlink(4),
      volume.sync,
      volume.create(2),
      volume.sync,
    ]),
    failing("write", 12, 2),
  ),
  onPage(
    "a page",
    inTurn([
      page.save(0, SMALL, 1),
      page.read(0),
      page.write(1, SMALL, 2),
      page.writeAndSave(0, LARGE, 3),
      page.save(1, LARGE, 4, false),
      page.replaceContent(0, SMALL, 5),
      page.replaceContent(1, SMALL, 6, false),
      page.replaceContent(3, SMALL, 7),
      page.read(3),
      page.read(1),
    ]),
    [syncAfter(5)],
  ),
  onPage(
    "a page's names",
    inTurn([
      page.save(0, SMALL, 1),
      page.mkdir(true, false),
      page.mkdir(false, false),
      page.mkdir(true, true),
      page.mkdir(true, false),
      page.link(0, 1),
      page.symlink(2),
      page.rename(1, 3, 2),
      page.rename(1, 3),
      page.exchange(0, 2),
      page.chmod(2, 5),
      page.chmod(3, 5),
      page.unlink(0),
      page.unlink(0),
      page.rmdir(false),
      page.rmdir(true),
      page.rmdir(false),
    ]),
  ),
  onPage(
    "a page's stages",
    inTurn([
      page.stage(0, SMALL, 1),
      page.stage(1, SMALL, 2, false),
      page.abortStage,
      page.stage(0, LARGE, 3),
      page.read(0),
    ]),
  ),
  onPage(
    "a page's requests that overlap",
    together([
      page.save(0, SMALL, 1),
      page.save(1, SMALL, 2, false),
      page.mkdir(false, false),
    ]).concat(
      together([
        page.read(0),
        page.unlink(0),
        page.unlink(0),
        page.save(0, SMALL, 3),
        page.read(1),
      ]),
    ),
    [syncAfter(1), syncAfter(4)],
  ),
  onPage(
    "a page and a lost root",
    inTurn([
      page.save(0, SMALL, 1),
      page.replaceContent(0, SMALL, 2, false),
      page.read(0),
      page.save(1, SMALL, 3),
      page.unlink(0),
      page.read(1),
    ]),
    failing("publish", 1, 3).concat(syncAfter(1), syncAfter(3)),
  ),
  onPage(
    "a page and a write that fails once",
    inTurn([page.save(0, SMALL, 1), page.save(0, LARGE, 2), page.save(1, SMALL, 3), page.read(0)]),
    failing("write", 8, 0).concat(syncAfter(1), syncAfter(3)),
  ),
]
