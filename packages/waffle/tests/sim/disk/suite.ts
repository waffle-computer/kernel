import { join } from "node:path"
import { DiskCheck, DiskWitness, OrderCheck, OrderWitness, TornWitness } from "./checks.ts"
import type { VolumeProgram } from "./tab.ts"
import { mutants, orderMutants, tornMutants } from "./mutants.ts"
import { diskInput, orderInput, TORN_LOOSE_MOST, tornInput } from "./inputs.ts"
import { runScenario, type DiskInput } from "./scenario.ts"
import {
  buildProgram,
  type Mutant,
  type PreparedSuite,
  type Program,
  type Suite,
  type World,
} from "../engine.ts"
import { diskFile, kernelFile, tableFile } from "./sources.ts"

const PROGRAM = join(import.meta.dir, "typescript-program.ts")

/**
 * Another way to choose among free blocks. Nothing may depend on which one a write gets, and this one uses blocks again
 * at once that would otherwise wait until the rest of the segment is full.
 */
const FIRST_FIT: Mutant = {
  name: "first-fit",
  file: diskFile("space.ts"),
  find: "    this.hand = run.block + run.count\n",
  replace: "    this.hand = ROOT_BLOCKS\n",
}

/** Every directory leaves memory after a commit if it can. */
const FORGETS_NAMES: Mutant = {
  name: "forgets-names",
  file: tableFile("names.ts"),
  find: "    this.makeRoom(this.at.inodes >> 3, this.at.dentries >> 3, 0)\n",
  replace: "    this.makeRoom(this.at.inodes, this.at.dentries, 0)\n",
}
/** So does every node of the tree, and there are many commits. Only time may depend on what is there. */
const FORGETS_NODES: readonly Mutant[] = [
  {
    name: "forgets-nodes",
    file: diskFile("disk.ts"),
    find: "const NODES_KEPT = 1024\n",
    replace: "const NODES_KEPT = 0\n",
  },
  {
    // An old folder then goes in several commits.
    name: "commits-few-records",
    file: diskFile("disk.ts"),
    find: "const GATHERED_WORDS = SEGMENT / 8\n",
    replace: "const GATHERED_WORDS = 1024\n",
  },
]

/** The checks of how the lock is used, which are only in builds for tests. */
export const LOCK_CHECKS: Mutant = {
  name: "lock-checks",
  file: kernelFile("tables", "shared-lock.ts"),
  find: 'const isChecked = typeof LOCK_CHECKS !== "undefined" && LOCK_CHECKS\n',
  replace: "const isChecked = true\n",
}

function variants(forgetsNames: Mutant): readonly (readonly Mutant[])[] {
  const forgetful = [forgetsNames].concat(FORGETS_NODES)
  return [[], [FIRST_FIT], forgetful, [FIRST_FIT].concat(forgetful)]
}
/**
 * The program in `entry` with these changes, in each of the variants that an input can ask for. `forgetsNames` is `FORGETS_NAMES` for
 * the disk Worker that the program has.
 */
export const buildVariants = <Exports extends VolumeProgram>(
  entry: string,
  changes: readonly Mutant[],
  mutant?: Mutant,
  forgetsNames = FORGETS_NAMES,
): Promise<readonly Program<Exports>[]> =>
  Promise.all(
    variants(forgetsNames).map((variant) =>
      buildProgram<Exports>(entry, LOCK_CHECKS, ...changes, ...variant, mutant),
    ),
  )
/** `begin` comes before each task of a program, with what this run does. */
export const preparedWith = <Exports extends VolumeProgram>(
  programs: readonly Program<Exports>[],
  begin: (program: Exports, world: World, input: DiskInput) => void = () => {},
): PreparedSuite<DiskInput> => ({
  fingerprint: programs.map(({ fingerprint }) => fingerprint).join(" "),
  run: (world, input) =>
    runScenario(
      world,
      (name) => {
        const program = programs[(input.isPacked ? 1 : 0) + (input.isForgetful ? 2 : 0)]!
        const worker = world.spawn(name, program)
        return {
          call: (label, task) =>
            world.call(worker, label, (exports) => {
              begin(exports, world, input)
              return task(exports)
            }),
          end: () => world.kill(worker),
        }
      },
      input,
    ),
})

export interface DiskSuite extends Suite<DiskInput> {
  /** What is different in the code of all its programs. */
  readonly changes: readonly Mutant[]
}
/** The volume of the shared storage under one writer, with crashes and a failing disk. */
export const diskSuiteWith = (name: string, ...changes: readonly Mutant[]): DiskSuite => ({
  name,
  input: diskInput,
  always: Object.values(DiskCheck),
  sometimes: Object.values(DiskWitness),
  delays: [0],
  mutants,
  changes,
  prepare: async (mutant) =>
    preparedWith(await buildVariants<VolumeProgram>(PROGRAM, changes, mutant)),
})
export const diskSuite = diskSuiteWith("disk")
/** The same with every step of a new root record in the next commit. Few seeds live long enough for more than the first one otherwise. */
export const promptSuite = diskSuiteWith("disk-prompt", {
  name: "steps-at-once",
  file: diskFile("flushes.ts"),
  find: "export const APART = 4\n",
  replace: "export const APART = 1\n",
})

/** The same volume on a disk that promises nothing about the order of its last flushes. */
const orderSuiteWith = (
  name: string,
  looseMost?: number,
  ...changes: readonly Mutant[]
): DiskSuite => ({
  ...diskSuiteWith(name, ...changes),
  input: orderInput(looseMost),
  always: Object.values(OrderCheck),
  sometimes: Object.values(OrderWitness),
  mutants: orderMutants,
})
export const orderSuite = orderSuiteWith("disk-order")
const SPACE = diskFile("space.ts")
/** The file gets shorter with only a few empty segments, or it would take many megabytes to see that. */
export const shortSuite = orderSuiteWith(
  "disk-order-short",
  undefined,
  {
    name: "keeps-little",
    file: SPACE,
    find: " + SPARE + AHEAD + ASIDE\n    if (",
    replace: " + SPARE\n    if (",
  },
  { name: "cuts-soon", file: SPACE, find: "Math.max(8, this.segments >> 1)", replace: "1" },
)
/** With more flushes at risk than the format is made for. What it finds is known, see `rates.ts`. */
export const looseSuites: readonly DiskSuite[] = [8, 16].map((most) =>
  orderSuiteWith(`disk-order-${most}`, most),
)

/** Root records arrive in part, while two or three tabs hand the volume over. */
const tornSuiteWith = (name: string, looseMost: number): DiskSuite => ({
  ...diskSuiteWith(name),
  input: tornInput(looseMost),
  sometimes: Object.values(TornWitness),
  mutants: tornMutants,
})
export const tornSuites = [
  tornSuiteWith("disk-torn", 0),
  tornSuiteWith("disk-torn-order", TORN_LOOSE_MOST),
] as const
