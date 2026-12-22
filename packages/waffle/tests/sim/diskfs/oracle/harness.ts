import { NodeKinds } from "../../../../core/node-kinds.js"
import { DiskfsDriver } from "../../../../vfs/diskfs/engine.js"
import { MutationKind, type InodeId } from "../../../../vfs/types.js"
import { checkCrashImage, type CheckOptions } from "./checker.js"
import { IMMEDIATE_STEPS, type DiskSteps } from "./disk-steps.js"
import { DiskHistory } from "./history.js"
import type { DiskProperty } from "./properties.js"
import { RecordedVolume } from "./recorded-volume.js"
import { StepDisk, type SurvivingWrites } from "./step-disk.js"

/** A fixed volume identity, so that a run depends on nothing but its requests. */
const UUID = new Uint8Array(16).fill(7)

export const nameOf = (name: string): Uint8Array => new TextEncoder().encode(name)

/** A volume on a step disk whose history is recorded from the first root on. */
export class TestVolume {
  private constructor(
    readonly disk: StepDisk,
    readonly history: DiskHistory,
    readonly volume: RecordedVolume,
    private readonly maxBlocks: bigint | undefined,
  ) {}

  static async format(steps: DiskSteps = IMMEDIATE_STEPS, maxBlocks?: bigint): Promise<TestVolume> {
    const history = new DiskHistory()
    const disk = new StepDisk(steps, { onPublish: history.publish })
    return TestVolume.open(disk, history, maxBlocks)
  }

  static async open(disk: StepDisk, history: DiskHistory, maxBlocks?: bigint): Promise<TestVolume> {
    const driver = await DiskfsDriver.open(disk, {
      formatIfEmpty: true,
      expectedUuid: UUID,
      autoGc: false,
      maxBlocks,
    })
    return new TestVolume(disk, history, new RecordedVolume(driver, history), maxBlocks)
  }

  get driver(): DiskfsDriver {
    return this.volume.driver
  }

  async create(
    name: string,
    parent: InodeId = 1n,
    nodeKind: "file" | "directory" = NodeKinds.FILE,
  ) {
    const { inode } = await this.volume.apply({
      kind: MutationKind.CREATE,
      parent,
      name: nameOf(name),
      nodeKind,
      mode: nodeKind === NodeKinds.FILE ? 0o644 : 0o755,
      uid: 0,
      gid: 0,
      exclusive: true,
    })
    return inode!.ino
  }

  async write(inode: InodeId, bytes: Uint8Array, offset = 0n): Promise<void> {
    await this.volume.apply({ kind: MutationKind.WRITE, inode, offset, bytes, append: false })
  }

  async unlink(name: string, parent: InodeId = 1n): Promise<void> {
    await this.volume.apply({ kind: MutationKind.UNLINK, parent, name: nameOf(name) })
  }

  /** The properties a crash now would break, each once. */
  async brokenByCrash(survives?: SurvivingWrites, options?: CheckOptions): Promise<DiskProperty[]> {
    return brokenIn(this.history, await this.disk.crashImage(survives), {
      maxBlocks: this.maxBlocks,
      ...options,
    })
  }
}

export async function brokenIn(
  ...args: Parameters<typeof checkCrashImage>
): Promise<DiskProperty[]> {
  const { violations } = await checkCrashImage(...args)
  return Array.from(new Set(violations.map(({ property }) => property)))
}
