/** Plans for folders at the limit of the rows, each with what its calls have to answer. */
import { Errno } from "../../../../kernel/tables/files.ts"
import {
  FILLED,
  LARGE,
  type ManyNamesInput,
  MOUNT_POINT,
  NamesAct,
  type NamesStep,
  pathOf,
  type PlainStep,
  SAME_HASH,
  startName,
  TOP,
} from "./many-names-input.ts"

/** The page, and a program in a Worker. */
const [PAGE, PROGRAM] = [0, 1] as const
type Details = Partial<Omit<PlainStep, "act" | "folder" | "name">>

const plain = (act: NamesAct, folder: string, name = "b", details: Details = {}): PlainStep => ({
  act,
  program: PAGE,
  folder,
  name,
  toFolder: folder,
  toName: name,
  value: 1,
  ...details,
})
const step = (...of: Parameters<typeof plain>): NamesStep => ({ ...plain(...of), beside: [] })
const ofDisk = (act: NamesAct, details: Details = {}): NamesStep => step(act, TOP, "b", details)

const sync = ofDisk(NamesAct.SYNC)
const late = ofDisk(NamesAct.BE_LATE)
const answer = ofDisk(NamesAct.ANSWER)
const listAll = (folder: string): NamesStep => step(NamesAct.LIST, folder, "b", { value: 2 })
/** Opening a folder lets its names come, unless they are there. */
const look = (folder: string, name = startName(0), details: Details = {}): NamesStep =>
  step(NamesAct.LOOK, folder, name, details)
/** Each of these folders fills more than half of the rows, so the names of one leave for those of the other. */
const pushOut = [look(FILLED), look(LARGE)]
const HALF = 35
/** Far more than there are rows. */
const MANY = 400

const [LONG, NEW] = [45, 70] as const
/** 255 bytes, which is as long as a name can be. */
const LONG_BYTES = 255
const longNames = Array.from({ length: LONG }, (_, i) => `${i}-`.padEnd(LONG_BYTES, "long-"))
const newNames = Array.from({ length: NEW }, (_, i) => `new${i}`)

/** What a call says, as the driver notes it. */
const says = (what: string, errno: number): string => `${what}: ${-errno}`

export interface NamesCase {
  readonly name: string
  readonly input: ManyNamesInput
  /** The notes of all calls that fail, in order. */
  readonly fails: readonly string[]
}
const plan = (
  name: string,
  [filled, large]: readonly [filled: number, large: number],
  steps: readonly NamesStep[],
  fails: readonly string[] = [],
): NamesCase => ({ name, input: { filled, large, steps }, fails })

/**
 * The top folder and its four names take five of the 63 rows, and every name of a folder takes one more. A larger folder can't be looked
 * into at all today.
 */
const MOST_NAMES = 58

/** One file after the other in the same folder. */
const makeAll = newNames.map((name) => step(NamesAct.WRITE, LARGE, name))
const noMoreRows = newNames
  .slice(MOST_NAMES)
  .map((name) => says(`write ${pathOf(LARGE, name)}`, Errno.NOSPC))

export const namesCases: readonly NamesCase[] = [
  plan(
    "a folder with a name for every row that is left",
    [0, MOST_NAMES],
    [look(LARGE), listAll(LARGE), look(FILLED, "b"), look(LARGE, startName(MOST_NAMES - 1))],
  ),
  plan(
    "a folder with one name more than that",
    [0, MOST_NAMES + 1],
    [look(LARGE), step(NamesAct.WRITE, LARGE, "new0"), look(TOP, "large"), look(FILLED, "b")],
    [
      says(`open ${pathOf(LARGE, startName(0))}`, Errno.NOMEM),
      says(`write ${pathOf(LARGE, "new0")}`, Errno.NOMEM),
    ],
  ),
  plan(
    "a folder with more names than rows gets another name, and doesn't go away",
    [0, MANY],
    [
      step(NamesAct.REMOVE_FOLDER, TOP, "large"),
      step(NamesAct.RENAME, TOP, "large", { toName: "new1" }),
      sync,
      look(TOP, "new1"),
      step(NamesAct.REMOVE_FOLDER, TOP, "new1"),
      listAll("/new1"),
    ],
    [
      says(`${NamesAct.REMOVE_FOLDER} /large`, Errno.NOTEMPTY),
      says(`${NamesAct.REMOVE_FOLDER} /new1`, Errno.NOTEMPTY),
      says("list some", Errno.NOMEM),
    ],
  ),
  plan(
    "a folder whose names have left is not empty",
    [HALF, HALF],
    [...pushOut, step(NamesAct.REMOVE_FOLDER, TOP, "a")],
    [says(`${NamesAct.REMOVE_FOLDER} /a`, Errno.NOTEMPTY)],
  ),
  plan(
    "names with the same hash leave and come back",
    [HALF, HALF - 5],
    [
      step(NamesAct.WRITE, LARGE, SAME_HASH[0], { value: 7 }),
      step(NamesAct.WRITE, LARGE, SAME_HASH[1], { value: 8 }),
      sync,
      ...pushOut,
      look(LARGE, SAME_HASH[0]),
      step(NamesAct.REMOVE, LARGE, SAME_HASH[0]),
      sync,
      ...pushOut,
      look(LARGE, SAME_HASH[1]),
      listAll(LARGE),
    ],
  ),
  plan(
    "a folder is listed while its names leave, come back and change",
    [HALF, HALF],
    [
      step(NamesAct.LIST, LARGE, "b", { program: PROGRAM, value: 1 }),
      look(FILLED),
      step(NamesAct.RENAME, LARGE, startName(3), { toFolder: TOP, toName: "new1" }),
      step(NamesAct.RENAME, LARGE, startName(33), { toFolder: TOP, toName: "new2" }),
      step(NamesAct.WRITE, LARGE, "new3"),
      sync,
      look(FILLED),
      step(NamesAct.LIST, LARGE, "b", { program: PROGRAM, value: 2 }),
    ],
  ),
  plan(
    "a file stays open while its folder is pushed",
    [HALF, HALF - 15],
    [
      step(NamesAct.KEEP, LARGE, startName(1), { program: PROGRAM }),
      step(NamesAct.WATCH, LARGE, startName(2), { program: PROGRAM }),
      look(FILLED),
      step(NamesAct.WRITE, LARGE, startName(1), { value: 9 }),
      sync,
      look(FILLED),
      step(NamesAct.READ_KEPT, LARGE, "b", { program: PROGRAM }),
    ],
  ),
  plan(
    "what is mounted stays while the names around it leave",
    [HALF, HALF],
    [
      step(NamesAct.MOUNT, MOUNT_POINT),
      step(NamesAct.WRITE, MOUNT_POINT, "new0", { value: 5 }),
      step(NamesAct.KEEP, MOUNT_POINT, "new0"),
      ...pushOut,
      step(NamesAct.UNMOUNT, MOUNT_POINT),
      step(NamesAct.READ_KEPT, MOUNT_POINT),
    ],
    [says(`${NamesAct.UNMOUNT} ${MOUNT_POINT}`, Errno.BUSY)],
  ),
  plan(
    "whoever waits for names ends, and the next one asks for others",
    [HALF, HALF],
    [
      look(LARGE),
      late,
      look(FILLED, startName(0), { program: PROGRAM }),
      ofDisk(NamesAct.END, { program: PROGRAM }),
      look(LARGE, startName(1), { program: PROGRAM }),
      answer,
      look(FILLED, startName(1), { program: PROGRAM }),
    ],
  ),
  plan(
    "a folder is listed in parts whose names are as long as a name can be",
    [HALF, 0],
    [
      ...longNames.map((name) => step(NamesAct.WRITE, LARGE, name)),
      sync,
      look(FILLED),
      listAll(LARGE),
    ],
  ),
  plan(
    "a full disk takes as many new names as there are rows",
    [0, 0],
    [ofDisk(NamesAct.FILL_UP), ...makeAll],
    noMoreRows,
  ),
  plan(
    "a folder grows until no row is left",
    [0, 0],
    [...makeAll, sync, listAll(LARGE)],
    noMoreRows,
  ),
]

/**
 * Names of two folders change and leave, and the power goes at this pause of the disk Worker. What is in memory of them then is gone, and
 * the disk has all names of some moment.
 */
export const cutAt = (pause: number): ManyNamesInput => ({
  filled: HALF,
  large: HALF,
  steps: [
    step(NamesAct.RENAME, LARGE, startName(3), { toFolder: TOP, toName: "new1" }),
    step(NamesAct.LINK, LARGE, startName(4), { toName: "new2" }),
    step(NamesAct.WRITE, LARGE, "new3"),
    step(NamesAct.REMOVE, LARGE, startName(5)),
    {
      ...sync,
      beside: [
        { after: 0, step: look(FILLED, startName(0), { program: PROGRAM }) },
        { after: pause, step: ofDisk(NamesAct.CUT_POWER) },
      ],
    },
    look(FILLED),
    look(LARGE, startName(4)),
  ],
})
