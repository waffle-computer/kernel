/** Volumes that a random number of changes, saves and new trees have made, and what each commit of them had. */
import { expect } from "bun:test"
import { newStat } from "../../../kernel/tables/files.ts"
import type { SharedDisk } from "../../../store/disk/disk.ts"
import { APART } from "../../../store/disk/flushes.ts"
import { leavesOf, NEVER, SIZES } from "../leaves.ts"
import { type Mounted, mounted } from "../mounted.ts"
import { type Random, randomFrom } from "../random.ts"
import { Recorder } from "../recorder.ts"
import { type Numbers, putNumber } from "./numbered.ts"

/** A save writes at most so many commits. */
const COMMITS = 40
/** A tree is there after so many saves. */
const SAVES = 400

/** Every node of the tree, as far as the disk has them. */
export function nodesOf({ index }: SharedDisk): number[] {
  const blocks: number[] = []
  try {
    index.tree.each(({ block }) => void (block > 0 && blocks.push(block)))
  } catch {
    // One of them isn't there. Those before it are enough.
  }
  return blocks
}

interface Leaf {
  readonly block: number
  readonly used: number
  /** Those that have everything in this one. */
  readonly files: readonly number[]
}
function leavesWith(disk: SharedDisk, paths: ReadonlyMap<number, string>): Leaf[] {
  const all = leavesOf(disk).map((leaf) => ({ ...leaf, files: new Set(leaf.files) }))
  return all.flatMap(({ block, used, files }, i) => {
    const beside = [all[i - 1], all[i + 1]]
    const own = Array.from(files).filter(
      (file) => paths.has(file) && !beside.some((leaf) => leaf?.files.has(file)),
    )
    return own.length > 0 ? [{ block, used, files: own }] : []
  })
}

/** What a story begins with. */
export interface Known {
  readonly now: Numbers
  /** By a file's number, which is where the tree has it. */
  readonly paths: ReadonlyMap<number, string>
  /** All blocks that were a node of a tree. */
  readonly nodes: ReadonlySet<number>
  readonly value: number
}
const NOTHING: Known = { now: new Map(), paths: new Map(), nodes: new Set(), value: 1 }

export class Story implements Known {
  readonly now: Map<string, number>
  readonly paths: Map<number, string>
  readonly nodes: Set<number>
  value: number
  /** What each commit had. */
  readonly states = new Map<number, Numbers>()
  /** One save can be several commits. What the earlier ones of them can have too. */
  readonly loose = new Map<number, Numbers>()
  /** The flushes in which another file went into a node that was given up. */
  readonly over: number[] = []
  /** Those in which a new tree had its record. */
  readonly trees: number[] = []
  isStuck = false
  /** The last commit in `states`. */
  private noted: number

  constructor(
    readonly file: Recorder,
    readonly mount: Mounted = mounted(file, SIZES),
    from: Known = NOTHING,
  ) {
    this.now = new Map(from.now)
    this.paths = new Map(from.paths)
    this.nodes = new Set(from.nodes)
    this.value = from.value
    mount.disk.checkpointAt = NEVER
    this.noted = this.group
    this.note()
  }
  get group(): number {
    return this.mount.disk.log.group
  }
  get leaves(): Leaf[] {
    return leavesWith(this.mount.disk, this.paths)
  }
  get step(): number {
    return this.file.steps.length - 1
  }

  put(path: string): void {
    this.value = (this.value % 250) + 1
    const number = putNumber(this.mount.store, path)
    if (number > 0) this.now.set(path, number)
  }
  remove(file: number): void {
    const path = this.paths.get(file)!
    if (this.mount.store.unlink(path) !== 0) return
    this.now.delete(path)
    this.paths.delete(file)
  }
  private note(): void {
    const { group, noted } = this
    const [state, before] = [new Map(this.now), this.states.get(noted)]
    for (let one = Math.max(group - COMMITS, noted + 1); before && one < group; one++) {
      this.states.set(one, state)
      this.loose.set(one, before)
    }
    this.states.set(group, state)
    this.noted = group
  }
  sync(): void {
    if (this.mount.store.sync() !== 0) this.isStuck = true
    this.note()
  }
  save(): void {
    this.put("/c")
    this.sync()
  }
  /** The newest record leads to a new tree, and the older one follows some flushes later. */
  tree(): void {
    const { disk } = this.mount
    const { checkpoints } = disk
    this.noteNodes()
    disk.checkpointAt = 0
    for (let i = 0; disk.checkpoints === checkpoints && !this.isStuck && i < SAVES; i++)
      if (!disk.step()) this.save()
    disk.checkpointAt = NEVER
    this.note()
    this.noteNodes()
    this.trees.push(this.step)
  }
  private noteNodes(): void {
    for (const block of nodesOf(this.mount.disk)) this.nodes.add(block)
  }
  /** The next contents go into this block, if the store lets them. */
  aimAt(block: number): boolean {
    const { space } = this.mount.disk
    if (space.isUsed(block)) return false
    space.hand = block
    this.over.push(this.step)
    return true
  }
}

// ---- Before the story ----

const FEWEST = 130
const IN_A_FOLDER = 12
const IN_A_RANGE = 20
/** Files in several nodes, with room in most of them: only then can two be joined. Both records lead to the same tree. */
export function volumeFrom(seed: number): Story {
  const random = randomFrom(seed)
  const story = new Story(new Recorder())
  const { store } = story.mount
  const stat = newStat()
  const count = FEWEST + random.below(250)
  const files = Array.from({ length: count }, (_, i) => i)
  // The folders come after all files, so that most nodes have nothing but files.
  for (const i of files) story.put(`/t${i}`)
  for (let i = 0; i * IN_A_FOLDER < count; i++) expect(store.mkdir(`/p${i}`, 0o755)).toBe(0)
  for (const i of files) {
    const [from, to] = [`/t${i}`, `/p${Math.floor(i / IN_A_FOLDER)}/f${i}`]
    expect([store.rename(from, to), store.stat(to, true, stat)]).toEqual([0, 0])
    story.now.set(to, story.now.get(from)!)
    story.now.delete(from)
    story.paths.set(stat.ino, to)
  }
  story.sync()
  thinOut(story, random)
  story.tree()
  for (let i = 0; i < 3 * APART; i++) story.save()
  story.nodes.clear()
  for (const block of nodesOf(story.mount.disk)) story.nodes.add(block)
  return story
}
const inOrder = ({ paths }: Story): number[] => Array.from(paths.keys()).toSorted((a, b) => a - b)
function thinOut(story: Story, random: Random): void {
  const files = inOrder(story)
  for (let from = 0; from < files.length; from += IN_A_RANGE) {
    if (random.chance(0.3)) continue
    const share = 0.3 + (0.4 * random.below(100)) / 100
    for (const file of files.slice(from, from + IN_A_RANGE))
      if (random.chance(share)) story.remove(file)
    story.sync()
  }
}

// ---- The story ----

/** So little is in use of a node that another one can be joined with it. */
const HAS_ROOM = 420

/** The node beside this one is emptied, a new tree is written, and then other contents go into what it has given up. */
function joinBeside(story: Story, random: Random, leaves: readonly Leaf[], block: number): void {
  const at = leaves.findIndex((leaf) => leaf.block === block)
  const beside = [leaves[at - 1], leaves[at + 1]].filter((leaf) => leaf !== undefined)
  if (beside.length === 0) return
  const kept = random.one([0, 1, 1, 2])
  for (const file of random.one(beside).files.slice(kept)) story.remove(file)
  if (random.chance(0.5)) changeSome(story, random, Array.from(story.paths.keys()), 6)
  story.sync()
  story.tree()
  for (let i = 0; i < 14 && !story.isStuck; i++) {
    if (random.chance(0.15)) story.mount.disk.flushAhead()
    const isThere = story.aimAt(block)
    story.save()
    if (isThere && random.chance(0.7)) return
  }
}
function changeSome(story: Story, random: Random, files: readonly number[], most: number): void {
  for (let i = random.below(most); i >= 0; i--) story.put(story.paths.get(random.one(files))!)
}

/** One of the changes that a page makes, by chance. */
function change(story: Story, random: Random, folders: readonly string[]): void {
  const files = inOrder(story)
  const what = random.below(10)
  if (what < 4 && files.length > 30) {
    const from = random.below(files.length)
    const kept = random.below(3)
    for (const file of files.slice(from, from + 10 + random.below(50)).slice(kept))
      story.remove(file)
    return story.sync()
  }
  if (what < 6) {
    changeSome(story, random, files, 6)
    return story.sync()
  }
  if (what === 6) {
    for (let i = random.below(8); i >= 0; i--)
      story.put(`/${random.one(folders)}/n${story.value}-${i}`)
    return story.sync()
  }
  if (what > 7) return
  for (let i = random.below(4); i >= 0; i--) story.mount.disk.flushAhead()
}
/** The next contents go into a block that was a node of an earlier tree. */
function reuseNode(story: Story, random: Random): void {
  const { space } = story.mount.disk
  const free = Array.from(story.nodes).filter((block) => !space.isUsed(block))
  if (free.length > 0) story.aimAt(random.one(free))
}
/** `leaves`: those that the volume had when both records led to the same tree. */
export function goOn(story: Story, random: Random, leaves: readonly Leaf[]): void {
  if (random.chance(0.8)) {
    const others = random.chance(0.2) ? leaves : leaves.slice(0, 1)
    const { block } = random.one(leaves.filter(({ used }) => used < HAS_ROOM).concat(others))
    joinBeside(story, random, leaves, block)
  }
  if (random.chance(0.7)) return
  const folders = Array.from(
    new Set(Array.from(story.paths.values(), (path) => path.split("/")[1]!)),
  )
  const turns = 3 + random.below(12)
  for (let turn = 0; turn < turns && !story.isStuck; turn++) {
    change(story, random, folders)
    if (random.chance(0.35)) story.tree()
    for (let i = random.below(6); i > 0 && !story.isStuck; i--) {
      if (random.chance(0.6)) reuseNode(story, random)
      story.save()
    }
  }
}
