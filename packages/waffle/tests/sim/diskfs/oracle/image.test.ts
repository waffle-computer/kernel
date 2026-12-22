import { describe, expect, test } from "bun:test"
import {
  decodeFileBlock,
  encodeFileBlock,
  encodeFreeIntervalCount,
  encodeInode,
} from "../../../../vfs/diskfs/codec.js"
import type { FaultingMemoryDisk } from "../../../../vfs/diskfs/disk.js"
import { unpackPbn } from "../../../../vfs/diskfs/format.js"
import {
  KeyTag,
  encodeFileBlockKey,
  encodeReverseLinkKey,
  encodeU64Key,
} from "../../../../vfs/diskfs/keys.js"
import { TestVolume, nameOf } from "./harness.js"
import { inspectImage } from "./image.js"
import { readSlots } from "./image-walk.js"
import { DiskProperty } from "./properties.js"
import { ImageEditor, newestSlot, pbnsOf } from "./tamper.js"

interface Sample {
  readonly image: FaultingMemoryDisk
  readonly paged: bigint
  readonly other: bigint
}

/** Two files with blocks and one without, in a directory, after two commits. */
async function sampleImage(): Promise<Sample> {
  const volume = await TestVolume.format()
  const directory = await volume.create("lib", 1n, "directory")
  const paged = await volume.create("paged", directory)
  await volume.write(paged, new Uint8Array(6000).fill(1))
  const other = await volume.create("other", directory)
  await volume.write(other, new Uint8Array(5000).fill(2))
  await volume.volume.sync()
  // The second commit writes every tree again, so an edit of the newest root damages no other.
  await volume.write(await volume.create("small", directory), nameOf("inline"))
  await volume.write(other, new Uint8Array(100).fill(5))
  await volume.volume.sync()
  return { image: await volume.disk.crashImage(), paged, other }
}

async function propertiesOf(image: FaultingMemoryDisk, maxBlocks?: bigint) {
  const { findings } = await inspectImage(image, maxBlocks)
  return Array.from(new Set(findings.map(({ property }) => property)))
}

async function firstDataBlock(edit: ImageEditor, ino: bigint) {
  const key = encodeFileBlockKey(ino, 0n)
  const value = await edit.btree.get(edit.roots.fileBlocks, key)
  return { key, ref: decodeFileBlock(value!).ref }
}

/** One planted defect per property. Each may only show up under its own name. */
const DEFECTS: readonly {
  readonly property: DiskProperty
  readonly defect: string
  readonly plant: (sample: Sample) => Promise<void>
}[] = [
  {
    property: DiskProperty.SLOTS,
    defect: "both slots are torn",
    plant: async ({ image }) => {
      image.corruptDurableMeta(0)
      image.corruptDurableMeta(1)
    },
  },
  {
    property: DiskProperty.ROOT_RECORD,
    defect: "the newest root record is damaged",
    plant: async ({ image }) => {
      const { newest } = await readSlots(image)
      image.corruptDurableBlock(unpackPbn(newest!.rootRef.pbn))
    },
  },
  {
    property: DiskProperty.TREE_PAGES,
    defect: "a page of the inode tree is damaged",
    plant: async ({ image }) => {
      const [page] = await pbnsOf(image, "inodes")
      image.corruptDurableBlock(unpackPbn(page!), 64)
    },
  },
  {
    property: DiskProperty.RECORDS,
    defect: "an inode has a number the volume never handed out",
    plant: async ({ image }) => (await ImageEditor.open(image)).seal({ nextIno: 3n }),
  },
  {
    property: DiskProperty.LINKS,
    defect: "a name lost its reverse link",
    plant: async ({ image, paged }) => {
      const edit = await ImageEditor.open(image)
      const key = encodeReverseLinkKey(paged, 2n, nameOf("paged"))
      edit.roots.reverseLinks = await edit.btree.delete(edit.roots.reverseLinks, key)
      await edit.seal()
    },
  },
  {
    property: DiskProperty.LINK_COUNTS,
    defect: "a file counts a link it does not have",
    plant: async ({ image, paged }) => {
      const edit = await ImageEditor.open(image)
      await edit.editInode(paged, (inode) => (inode.nlink = 2n))
      await edit.seal()
    },
  },
  {
    property: DiskProperty.LOST_INODES,
    defect: "an inode has no name and is on no list",
    plant: async ({ image }) => {
      const edit = await ImageEditor.open(image)
      const root = await edit.inode(1n)
      const lost = { ...root, ino: 90n, nlink: 0n }
      const key = encodeU64Key(KeyTag.INODE, lost.ino)
      edit.roots.inodes = await edit.btree.put(edit.roots.inodes, key, encodeInode(lost))
      await edit.seal({ nextIno: 91n })
    },
  },
  {
    property: DiskProperty.FILE_LAYOUT,
    defect: "a shortened file keeps its old bytes past the end",
    plant: async ({ image, paged }) => {
      const edit = await ImageEditor.open(image)
      await edit.editInode(paged, (inode) => (inode.size = 5000n))
      await edit.seal()
    },
  },
  {
    property: DiskProperty.SHARED_BLOCK,
    defect: "two files use one block",
    plant: async ({ image, paged, other }) => {
      const edit = await ImageEditor.open(image)
      const { ref } = await firstDataBlock(edit, paged)
      const { key } = await firstDataBlock(edit, other)
      const value = encodeFileBlock({ ref })
      edit.roots.fileBlocks = await edit.btree.put(edit.roots.fileBlocks, key, value)
      await edit.seal()
    },
  },
  {
    property: DiskProperty.LIVE_BLOCK_FREE,
    defect: "a block of a file is listed as free",
    plant: async ({ image, paged }) => {
      const edit = await ImageEditor.open(image)
      const { ref } = await firstDataBlock(edit, paged)
      const key = encodeU64Key(KeyTag.FREE_INTERVAL, ref.pbn)
      const { freeIntervals } = edit.roots
      edit.roots.freeIntervals = await edit.btree.put(
        freeIntervals,
        key,
        encodeFreeIntervalCount(1n),
      )
      await edit.seal()
    },
  },
  {
    property: DiskProperty.FALLBACK_ROOT,
    defect: "a page only the older root uses was written over",
    plant: async ({ image }) => {
      const { fallback } = await readSlots(image)
      image.corruptDurableBlock(unpackPbn(fallback!.rootRef.pbn))
    },
  },
  {
    property: DiskProperty.ACCOUNTING,
    defect: "the root counts a block no extent has",
    plant: async ({ image }) => {
      const edit = await ImageEditor.open(image)
      await edit.seal({ allocatedBlocks: edit.record.allocatedBlocks + 1n })
    },
  },
]

test("a sound image has no findings", async () => {
  const { image } = await sampleImage()
  const report = await inspectImage(image)
  expect(report.findings).toEqual([])
  expect(Array.from(report.tree!.keys())).toEqual(
    expect.arrayContaining(["", "/lib", "/lib/other", "/lib/paged", "/lib/small"]),
  )
})

describe("a planted defect is found under its own name", () => {
  test.each(DEFECTS.map((entry) => [entry.property, entry.defect, entry.plant] as const))(
    "%s: %s",
    async (property, _defect, plant) => {
      const sample = await sampleImage()
      await plant(sample)
      expect(await propertiesOf(sample.image)).toEqual([property])
    },
  )

  test("space.block-limit: the volume spans more than its limit", async () => {
    const { image } = await sampleImage()
    expect(await propertiesOf(image, 1000n)).toEqual([])
    expect(await propertiesOf(image, 8n)).toEqual([DiskProperty.BLOCK_LIMIT])
  })

  test("image.data-blocks: a block of a file is damaged", async () => {
    const { image, paged } = await sampleImage()
    const { ref } = await firstDataBlock(await ImageEditor.open(image), paged)
    image.corruptDurableBlock(unpackPbn(ref.pbn))
    // Both roots still share the file, so the older one is damaged too.
    expect(await propertiesOf(image)).toEqual([
      DiskProperty.DATA_BLOCKS,
      DiskProperty.FALLBACK_ROOT,
    ])
  })
})

test("a torn slot falls back to the older root, and a damaged newest root does not", async () => {
  const torn = await sampleImage()
  torn.image.corruptDurableMeta(await newestSlot(torn.image))
  const report = await inspectImage(torn.image)
  expect(report.findings).toEqual([])
  expect(report.tree!.has("/lib/paged")).toBe(true)
  expect(report.tree!.has("/lib/small")).toBe(false)
})
