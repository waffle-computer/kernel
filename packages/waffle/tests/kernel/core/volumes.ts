/**
 * Volumes come and go, in Rust and in TypeScript, each on the same tables, with files in them and programs that use those. What is
 * done and where is random. In a process: `LAB_CORE=rust-checked bun packages/waffle/tests/kernel/core/volumes.ts [SEEDS]`.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Open } from "../../../kernel/abi/wire.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import {
  FIRST_VOLUME,
  Head,
  MountField,
  MountState,
} from "../../../kernel/core-ts/files/src/shared/layout.ts"
import { mountRow, volumesOf } from "../../../kernel/core-ts/files/src/shared/mounts.ts"
import { Volumes } from "../../../kernel/core-ts/late/volumes.ts"
import { copyOf, differences, restore, tablesOf } from "../compared-tables.ts"
import { AT_CWD, broken, clock, LONG, stopClock } from "../world.ts"
import { coreFile } from "./files.ts"
import { Program } from "./program.ts"
import { Dice } from "./dice.ts"
import { checkStores, saveReached, strayStores } from "./store-check.ts"
import { chooseCore } from "./version.ts"

const SEEDS = Number(process.argv[2] ?? 60)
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
  private readonly core = this.h.world.kernel.core as RustCore | undefined
  private readonly typescript = new Volumes(this.h.world.files)
  private readonly rust = new Volumes(this.h.world.files, this.core)
  private readonly program = new Program(this.h)
  private readonly open: number[] = []
  constructor(private readonly dice: Dice) {
    this.h.world.files.makeDirs("/proc")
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
  /** Both do it, each on the same tables. */
  private both(kind: string, path: string, more: string, act: (volumes: Volumes) => number): void {
    const what = `${kind} ${path.slice(0, 40)}${more}`
    const { world } = this.h
    const live = tablesOf(world)
    const before = copyOf(live)
    // The page mounts as root without a process for /proc/self.
    world.files.actFor(0, 0)
    const want = act(this.typescript)
    const after = copyOf(live)
    restore(live, before)
    const isPlace = PLACES.includes(path)
    const seenBefore = isPlace ? this.sees(path) : undefined
    const got = act(this.rust)
    if (seenBefore !== undefined && (this.sees(path) === seenBefore) === got >= 0)
      wrong.push(`${what}: ${got}, and a program that has been there sees ${seenBefore}`)
    const told = `${kind} ${want < 0 ? want : "done"}`
    seen.set(told, (seen.get(told) ?? 0) + 1)
    if (got !== want) wrong.push(`${what}: ${got} instead of ${want}`)
    for (const text of differences(after, live, true).slice(0, 5)) wrong.push(`${what}: ${text}`)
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
      ...(mode && { mode }),
    }
    const more = ` ${JSON.stringify(options)}`
    this.both("mount", path, more, (volumes) => volumes.mount(path, options))
  }
  private unmount(path = this.place()): void {
    this.both("unmount", path, "", (volumes) => volumes.unmount(path))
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

stopClock()
await chooseCore(process.env.LAB_CORE, coreFile)
await checkStores(process.env.LAB_CORE)
const begun = performance.now()
for (let seed = 1; seed <= SEEDS; seed++) {
  clock.now += seed
  const before = wrong.length
  new Scene(new Dice(seed)).play()
  if (wrong.length > before) wrong.push(`(seed ${seed})`)
}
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
process.exit(bad.length === 0 ? 0 : 1)
