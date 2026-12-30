/**
 * Mounts and unmounts among programs that use the same paths. Check each result and the table
 * changes against the recorded history, then check what a program sees and what remains.
 * Additional seeds still check visibility, metadata, accounting, and the table invariants.
 * In a process: `LAB_CORE=rust-checked bun packages/waffle/tests/kernel/core/volumes.ts [SEEDS]`.
 */
import { positiveCount } from "./counts.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Open } from "../../../kernel/abi/wire.ts"
import {
  FIRST_VOLUME,
  Head,
  InodeField,
  ModeFlag,
  MountField,
  MountState,
  PERMISSIONS,
} from "../../../kernel/tables/store.ts"
import { mountRow, type MountOptions, volumesOf } from "../../../kernel/tables/mounts.ts"
import type { RustCore } from "../core.ts"
import { changes, OrderAnswers, type OrderWriter } from "./order-answers.ts"
import { copyOf, tablesOf } from "../compared-tables.ts"
import { AT_CWD, broken, clock, LONG, stopClock } from "../world.ts"
import { coreFile } from "./files.ts"
import { Program } from "./program.ts"
import { Dice } from "./dice.ts"
import { checkStores, saveReached, strayStores } from "./store-check.ts"
import { chooseCore } from "./version.ts"
import { sweep, unmount } from "./volume-calls.ts"

const RECORDED = 60
const SEEDS = positiveCount(process.argv[2] ?? RECORDED, "seed count")
const STEPS = 60
const PLACES = [
  "/open/d",
  "/open/e",
  "/home/u/pub",
  "/home/u/pub/deep",
  "/homel/pub",
  "/proc",
  "/dev",
]
/** Where nothing can be mounted, or nothing is there. */
const ODD = [
  "/",
  "/etc/passwd",
  "/none",
  "/open/a/",
  "/proc/self",
  "/loop1",
  "",
  "open/d",
  `/${"x".repeat(5000)}`,
]
const NAMES = ["a", "b", LONG, `${LONG}2`, "sub", "sub/one", "sub/two", "deep", "deep/er"]

const wrong: string[] = []
const seen = new Map<string, number>()

class Scene {
  private readonly h = new Hand(false)
  private readonly core = this.h.world.kernel.core as RustCore
  private readonly program = new Program(this.h)
  private readonly open: number[] = []
  constructor(
    private readonly dice: Dice,
    private readonly answers: OrderAnswers,
  ) {
    this.h.world.root.mkdir("/proc")
  }
  private place(): string {
    const { dice } = this
    return dice.rarely(5) ? dice.of(ODD) : dice.of(PLACES)
  }
  /** The file that a program finds there. The core remembers it for the next time. */
  private sees(path: string): string | undefined {
    const { program } = this
    return program.stat(path) === 0 ? program.facts.file : undefined
  }
  private check(path: string, act: () => number, options?: MountOptions): void {
    const kind = options ? "mount" : "unmount"
    const more = options ? " " + JSON.stringify(options) : ""
    const what = `${kind} ${path.slice(0, 40)}${more}`
    const { world } = this.h
    const live = tablesOf(world)
    const before = copyOf(live)
    const observe = (answer: number) => ({
      result: `${kind} ${answer}`,
      words: changes(before, live),
    })
    this.answers.compare(
      live,
      (other) => observe(options ? other.mount(world, path, options) : other.unmount(world, path)),
      before,
    )
    const seenBefore = PLACES.includes(path) ? this.sees(path) : undefined
    const got = act()
    const result = observe(got)
    this.answers.check(what, result)
    if (got < 0 && result.words.length) wrong.push(`${what}: refusal ${got} changed the tables`)
    if (seenBefore !== undefined) {
      const after = this.sees(path)
      if (after === undefined || (after === seenBefore) === got >= 0)
        wrong.push(`${what}: ${got}, a program saw ${seenBefore} and now sees ${after}`)
    }
    const told = `${kind} ${got < 0 ? got : "done"}`
    seen.set(told, (seen.get(told) ?? 0) + 1)
  }
  private mount(): void {
    const { dice } = this
    const path = this.place()
    const computed = path === "/proc" || dice.rarely(9)
    const pages = dice.rarely(2) ? undefined : dice.below(20)
    const mode = dice.rarely(3) ? 0o1777 : undefined
    const hasOwnRoom = dice.rarely(3)
    const options = {
      computed,
      hasOwnRoom,
      ...(pages !== undefined && { pages }),
      ...(mode !== undefined && { mode }),
    }
    const max = this.h.world.store[mountRow(FIRST_VOLUME) + MountField.LIMIT]!
    const flags = (mode ?? 0o755) | (computed ? ModeFlag.NAMES_COMPUTED : 0)
    const limit = computed ? 0 : (pages ?? max)
    this.check(
      path,
      () => {
        sweep(this.core)
        const volume = this.core.tryMount(path, flags, limit, hasOwnRoom)
        if (volume > FIRST_VOLUME) this.mounted(volume, flags, limit, hasOwnRoom)
        return volume
      },
      options,
    )
  }
  /** Also applies to seeds beyond those with written answers. */
  private mounted(volume: number, flags: number, limit: number, own: boolean): void {
    const { store, at } = this.h.world
    const row = mountRow(volume)
    const root = at.inode + store[row + MountField.ROOT]! * InodeField.WORDS
    const mode = store[root + InodeField.MODE]! & (PERMISSIONS | ModeFlag.NAMES_COMPUTED)
    if (mode !== flags) wrong.push(`volume ${volume}: mode ${mode} instead of ${flags}`)
    if (store[row + MountField.LIMIT] !== limit || store[row + MountField.OWN_ROOM] !== Number(own))
      wrong.push(`volume ${volume}: expected ${limit} pages, own room ${own}`)
  }
  private unmount(path = this.place()): void {
    this.check(path, () => unmount(this.core, path))
  }
  /** A file or a directory somewhere in a volume, perhaps. */
  private make(): void {
    const { dice, h } = this
    const { by } = h.world
    const path = `${dice.of(PLACES)}/${dice.of(NAMES)}`
    if (dice.rarely(3)) return void by.mkdir(h.task, AT_CWD, path, 0o755)
    if (dice.rarely(4)) return void by.symlink(h.task, "somewhere", AT_CWD, path)
    const fd = h.open(path, { flags: Open.CREAT, write: true })
    if (fd < 0) return
    by.write(h.task, fd, new Uint8Array(dice.below(3) * 5000).fill(7))
    if (dice.rarely(4)) this.open.push(fd)
    else by.close(h.task, fd)
  }
  /** What is open or somebody's directory keeps its volume. */
  private use(): void {
    const { dice, h, open } = this
    const { by } = h.world
    if (dice.rarely(4)) return void by.chdir(h.task, dice.of(PLACES))
    if (dice.rarely(2)) by.chdir(h.task, "/")
    const fd = open.pop()
    if (fd !== undefined) by.close(h.task, fd)
  }
  play(): void {
    const { dice, h } = this
    const acts = [this.mount, this.mount, this.unmount, this.make, this.make, this.make, this.use]
    for (let step = 0; step < STEPS; step++) dice.of(acts).call(this)
    for (const fd of this.open) h.world.by.close(h.task, fd)
    h.world.by.chdir(h.task, "/")
    // The inner ones first.
    for (let left = PLACES.length; left > 0; left--) for (const path of PLACES) this.unmount(path)
    const { store: w } = h.world
    for (const volume of volumesOf(w))
      wrong.push(
        `volume ${volume} is ${MountState[w[mountRow(volume) + MountField.STATE]!]} in the end`,
      )
    if (w[mountRow(FIRST_VOLUME) + MountField.PAGES] !== 0)
      wrong.push("pages of volumes that are gone still count")
    if (w[Head.DYING] !== 0) wrong.push("somebody has yet to free a file")
    wrong.push(...broken(h.world))
  }
}

export async function runVolumes(writer?: OrderWriter): Promise<void> {
  const answers = new OrderAnswers(
    new URL("./answers/volumes.txt", import.meta.url),
    wrong,
    RECORDED,
    writer,
  )
  stopClock()
  await chooseCore(process.env.LAB_CORE, coreFile)
  await checkStores(process.env.LAB_CORE)
  const begun = performance.now()
  for (let seed = 1; seed <= SEEDS; seed++) {
    clock.now += seed
    const before = wrong.length
    answers.begin(seed)
    new Scene(new Dice(seed), answers).play()
    if (wrong.length > before) wrong.push(`(seed ${seed})`)
  }
  answers.end()
  await saveReached()
  const bad = wrong.concat(Array.from(strayStores))
  const kinds = Array.from(seen, ([kind, count]) => `${kind}: ${count}`)
    .toSorted()
    .join(", ")
  const took = Math.round(performance.now() - begun)
  console.log(
    bad.length === 0
      ? `ok: ${SEEDS} systems, ${took} ms. ${kinds}`
      : `WRONG\n${bad.slice(0, 40).join("\n")}\n${kinds}`,
  )
  if (bad.length) throw new Error("volumes failed")
}
if (import.meta.main) await runVolumes()
