/** Plans for folders at the limit of the rows, each with what its calls have to answer. */
import { Errno } from "../../../../kernel/tables/files.ts"
import { NamesWitness } from "./checks.ts"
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
import { OPEN_FAILS, READ_FAILS } from "./many-names-mutants.ts"
import type { SearchMutant } from "./suite.ts"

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
/** Look up one name, bringing it from disk if needed. */
const look = (folder: string, name = startName(0), details: Details = {}): NamesStep =>
  step(NamesAct.LOOK, folder, name, details)
/** Together the two folders have more files than there are rows. */
const pushOut = [look(FILLED), look(LARGE)]
const HALF = 35
/** Far more than there are rows. */
const MANY = 400

const [LONG, NEW] = [45, 70] as const
/** 255 bytes, which is as long as a name can be. */
const LONG_BYTES = 255
const longNames = Array.from({ length: LONG }, (_, i) => `${i}-`.padEnd(LONG_BYTES, "long-"))
const newNames = Array.from({ length: NEW }, (_, i) => `new${i}`)

type FromTo = readonly [folder: string, name: string, toFolder: string, toName: string]
const move = (...[folder, name, toFolder, toName, program = PAGE]: [...FromTo, program?: number]) =>
  step(NamesAct.RENAME, folder, name, { toFolder, toName, program })
const link = (...[folder, name, toFolder, toName]: FromTo): NamesStep =>
  step(NamesAct.LINK, folder, name, { toFolder, toName })
const moving = (folder: string, name: string, toFolder: string, toName: string): string =>
  `${NamesAct.RENAME} ${pathOf(folder, name)} to ${pathOf(toFolder, toName)}`
const linking = (folder: string, name: string, toFolder: string, toName: string): string =>
  `${NamesAct.LINK} ${pathOf(folder, name)} as ${pathOf(toFolder, toName)}`

/** What a call says, as the driver notes it. */
const says = (what: string, errno: number): string => `${what}: ${-errno}`

export interface NamesCase {
  readonly name: string
  readonly input: ManyNamesInput
  /** The notes of all calls that fail, in order. */
  readonly fails: readonly string[]
  /** What has to come about, or the plan says nothing. */
  readonly reaches: readonly string[]
}
const plan = (
  name: string,
  [filled, large]: readonly [filled: number, large: number],
  steps: readonly NamesStep[],
  { fails = [], reaches = [] }: Partial<Pick<NamesCase, "fails" | "reaches">> = {},
): NamesCase => ({ name, input: { filled, large, steps }, fails, reaches })
const { FULL, GAVE_UP, LEFT, LISTED_CHANGES, TABLE, WAITED } = NamesWitness

/** A full disk cannot save new files. Five of the 63 usable rows are taken by the root and its four children. */
const UNSAVED_FILES = 58

/** One file after the other in the same folder. */
const makeAll = newNames.map((name) => step(NamesAct.WRITE, LARGE, name))
const noMoreRows = newNames
  .slice(UNSAVED_FILES)
  .map((name) => says(`write ${pathOf(LARGE, name)}`, Errno.NOSPC))

/** Empty a folder that needed a table, then save its removal. */
export const removeLarge = plan(
  "a folder gives back its table when its last name and the folder itself are removed",
  [0, NEW],
  Array.from({ length: NEW }, (_, i) => step(NamesAct.REMOVE, LARGE, startName(i))).concat(
    step(NamesAct.REMOVE_FOLDER, TOP, "large"),
    sync,
  ),
  { reaches: [TABLE] },
)

export const namesCases: readonly NamesCase[] = [
  plan(
    "a rename succeeds while a removed folder awaits a save",
    [0, UNSAVED_FILES],
    [
      sync,
      step(NamesAct.REMOVE_FOLDER, TOP, MOUNT_POINT.slice(TOP.length)),
      move(LARGE, startName(0), FILLED, "new0"),
    ],
  ),
  plan(
    "a directory with 58 files can be listed beside the root",
    [0, UNSAVED_FILES],
    [look(LARGE), listAll(LARGE), look(FILLED, "b"), look(LARGE, startName(UNSAVED_FILES - 1))],
  ),
  plan(
    "a directory with 59 files still accepts a new name",
    [0, UNSAVED_FILES + 1],
    [look(LARGE), step(NamesAct.WRITE, LARGE, "new0"), look(TOP, "large"), look(FILLED, "b")],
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
    {
      fails: [
        says(`${NamesAct.REMOVE_FOLDER} /large`, Errno.NOTEMPTY),
        says(`${NamesAct.REMOVE_FOLDER} /new1`, Errno.NOTEMPTY),
      ],
      reaches: [TABLE],
    },
  ),
  plan(
    "a folder whose names have left is not empty",
    [HALF, HALF],
    [...pushOut, step(NamesAct.REMOVE_FOLDER, TOP, "a")],
    { fails: [says(`${NamesAct.REMOVE_FOLDER} /a`, Errno.NOTEMPTY)], reaches: [LEFT] },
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
    { reaches: [LEFT] },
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
    { reaches: [LEFT, LISTED_CHANGES] },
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
    { reaches: [LEFT] },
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
    { fails: [says(`${NamesAct.UNMOUNT} ${MOUNT_POINT}`, Errno.BUSY)], reaches: [LEFT] },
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
    { reaches: [GAVE_UP, WAITED] },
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
    { reaches: [LEFT] },
  ),
  plan(
    "a full disk takes as many new names as there are rows",
    [0, 0],
    [ofDisk(NamesAct.FILL_UP), ...makeAll],
    { fails: noMoreRows, reaches: [LEFT] },
  ),
  plan("a folder grows beyond the last row", [0, 0], [...makeAll, sync, listAll(LARGE)], {
    reaches: [LEFT],
  }),
  plan(
    "a rename and a write below its source both finish when the folders do not fit together",
    [HALF, HALF],
    [
      late,
      move(FILLED, startName(0), LARGE, "new0", PROGRAM),
      step(NamesAct.WRITE, "/a/b", "d"),
      answer,
      look(LARGE, "new0"),
      look("/a/b", "d"),
    ],
    { reaches: [LEFT, WAITED] },
  ),
  // An open alias keeps the file while other names leave.
  plan(
    "two calls wait for the same folder, and both find it once it has come",
    [HALF, HALF],
    [
      link(LARGE, startName(0), "/c", "new0"),
      sync,
      look(FILLED),
      step(NamesAct.KEEP, "/c", "new0", { program: PROGRAM }),
      late,
      look(LARGE, startName(1)),
      look(LARGE, startName(2), { program: PROGRAM }),
      answer,
    ],
    { reaches: [LEFT, WAITED] },
  ),
  plan(
    "a lookup fits before another program frees a directory row",
    [0, UNSAVED_FILES + 1],
    [
      late,
      look(LARGE, startName(0), { program: PROGRAM }),
      step(NamesAct.REMOVE_FOLDER, TOP, "c"),
      answer,
    ],
    { reaches: [WAITED] },
  ),
  plan(
    "a listing that starts beside a rename can finish too",
    [HALF, 25],
    [
      step(NamesAct.MAKE_FOLDER, "/a/b", "d"),
      step(NamesAct.WRITE, "/a/b/d", "new0"),
      sync,
      look(LARGE),
      late,
      move(FILLED, startName(0), LARGE, "new9", PROGRAM),
      listAll("/a/b/d"),
      answer,
      look(LARGE, "new9"),
    ],
    { reaches: [LEFT, WAITED] },
  ),
  // The disk has the folder as it was at first. It had another place then, and the file shows that the power was cut.
  plan(
    "a folder that was made again is back in its old place after a power cut",
    [2, 2],
    [
      step(NamesAct.REMOVE_FOLDER, TOP, "c"),
      step(NamesAct.MAKE_FOLDER, TOP, "c"),
      step(NamesAct.WRITE, "/c", "new0"),
      ofDisk(NamesAct.CUT_POWER),
      listAll(TOP),
      look("/c", "new0"),
    ],
    { fails: [says("open /c/new0", Errno.NOENT)] },
  ),
  plan(
    "a full disk takes nothing new, and everything else goes on",
    [5, 5],
    [
      step(NamesAct.KEEP, FILLED, startName(0)),
      step(NamesAct.READ_KEPT, FILLED),
      look(LARGE),
      ofDisk(NamesAct.FILL_UP),
      step(NamesAct.WRITE, FILLED, startName(1), { value: 7 }),
      sync,
      step(NamesAct.WRITE, FILLED, "new0"),
      step(NamesAct.WRITE, FILLED, startName(1)),
      step(NamesAct.READ_KEPT, FILLED),
      look(FILLED, startName(1)),
      listAll(LARGE),
      move(FILLED, startName(2), LARGE, "new1"),
      step(NamesAct.REMOVE, FILLED, startName(3)),
      step(NamesAct.REMOVE, LARGE, startName(3)),
      ofDisk(NamesAct.HAVE_ROOM),
      sync,
      step(NamesAct.WRITE, FILLED, "new0"),
    ],
    {
      fails: [
        says(`write ${pathOf(FILLED, "new0")}`, Errno.NOSPC),
        says(`write into ${pathOf(FILLED, startName(1))}`, Errno.NOSPC),
      ],
      reaches: [FULL],
    },
  ),
  removeLarge,
  // When more than one thing is wrong with a call, these say which of them it tells.
  plan(
    "a folder gets no second name, also where something else is mounted",
    [0, 0],
    [
      step(NamesAct.MOUNT, MOUNT_POINT),
      link(FILLED, "b", TOP, "new0"),
      link(FILLED, "b", MOUNT_POINT, "new0"),
      link(TOP, "m", FILLED, "new0"),
      link(TOP, "m", MOUNT_POINT, "new0"),
      step(NamesAct.WRITE, MOUNT_POINT, "new1"),
      link(FILLED, "b", MOUNT_POINT, "new1"),
    ],
    {
      fails: [
        says(linking(FILLED, "b", TOP, "new0"), Errno.PERM),
        says(linking(FILLED, "b", MOUNT_POINT, "new0"), Errno.XDEV),
        says(linking(TOP, "m", FILLED, "new0"), Errno.XDEV),
        says(linking(TOP, "m", MOUNT_POINT, "new0"), Errno.PERM),
        says(linking(FILLED, "b", MOUNT_POINT, "new1"), Errno.EXIST),
      ],
    },
  ),
  plan(
    "nothing gets the name of a folder that it is in",
    [0, 0],
    [
      step(NamesAct.WRITE, "/a/b", "f0"),
      step(NamesAct.MAKE_FOLDER, "/a/b", "d"),
      move("/a/b", "f0", FILLED, "b"),
      move("/a/b", "d", FILLED, "b"),
      move(FILLED, "b", "/a/b", "d"),
      move(FILLED, "b", FILLED, "b"),
    ],
    {
      fails: [
        says(moving("/a/b", "f0", FILLED, "b"), Errno.NOTEMPTY),
        says(moving("/a/b", "d", FILLED, "b"), Errno.NOTEMPTY),
        says(moving(FILLED, "b", "/a/b", "d"), Errno.INVAL),
      ],
    },
  ),
  plan(
    "what is mounted keeps its name",
    [1, 0],
    [
      step(NamesAct.MOUNT, MOUNT_POINT),
      move(TOP, "m", TOP, "m"),
      move(TOP, "m", FILLED, startName(0)),
      move(TOP, "m", FILLED, "new0"),
      move(FILLED, startName(0), TOP, "m"),
      move(FILLED, "b", TOP, "m"),
      move(FILLED, "new0", MOUNT_POINT, "new0"),
    ],
    {
      fails: [
        says(moving(TOP, "m", FILLED, startName(0)), Errno.NOTDIR),
        says(moving(TOP, "m", FILLED, "new0"), Errno.BUSY),
        says(moving(FILLED, startName(0), TOP, "m"), Errno.ISDIR),
        says(moving(FILLED, "b", TOP, "m"), Errno.BUSY),
        says(moving(FILLED, "new0", MOUNT_POINT, "new0"), Errno.XDEV),
      ],
    },
  ),
]

/** A pending lookup in a large folder cannot explain a failure of a call whose names already fit. */
const meanwhile = (call: NamesStep): ManyNamesInput => ({
  filled: 5,
  large: 90,
  steps: [
    step(NamesAct.KEEP, FILLED, startName(0)),
    late,
    look(LARGE, startName(0), { program: PROGRAM }),
    call,
    answer,
  ],
})
export const falseLacks: readonly (readonly [SearchMutant, ManyNamesInput])[] = [
  [READ_FAILS, meanwhile(step(NamesAct.READ_KEPT, FILLED))],
  [OPEN_FAILS, meanwhile(look(FILLED, "new0"))],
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
