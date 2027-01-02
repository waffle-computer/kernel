/** Copies of a program on a saved volume, on later pages that have neither the program nor a receipt for it. */
import { installPrograms } from "../../../../../kernel/page/api/catalog.ts"
import {
  MOST_ROWS,
  PROGRAMS,
  type Row,
  siteBook,
} from "../../../../../kernel/page/own/remembered.ts"
import { answerOf } from "../../../../../store/database.ts"
import { SITE_SIGN } from "../../../../../store/disk/site-sign.ts"
import { type PageCase, type Place, sleep } from "../case.ts"
import { inStep, STEP_MS } from "../life/tools.ts"
import { digestOf, PROGRAM, REFUSED, runIn, saved, withOptions } from "./cases.ts"
import {
  asking,
  COPY,
  heardIn,
  nameOf,
  packageOf,
  print,
  PRINTED,
  receiptOfBuild,
  TOOL,
  untilHeard,
} from "./copies-cases.ts"

const NO_RECEIPT =
  "Error: A prepared program in the workspace can't run, because this page has no receipt for it. " +
  "Install it again, or give its receipt to the page in `preparedReceipts`."
const LOOK_MS = 10
const ONE_DAY = 1

const { write } = siteBook
const read = siteBook.read as () => Promise<readonly Row[]>
/** A page writes its rows down while it goes on. */
async function rowOfShell(): Promise<Row> {
  const { sha256 } = (await receiptOfBuild()).output
  while (true) {
    const row = (await read()).find((one) => one.sha256 === sha256)
    if (row) return row
    await sleep(LOOK_MS)
  }
}

/** As if the site had vouched for so many others on that day. */
const rowsOf = (count: number, now: Row, day: number): Promise<Row[]> =>
  Promise.all(
    Array.from({ length: count }, async (_, at) => ({
      ...now,
      sha256: await digestOf(new TextEncoder().encode(String(at))),
      day,
    })),
  )
/** More than the numbers that are left for programs when each row has one. */
const MANY_RECEIPTS = 600

/** An earlier page, whose user has made a copy of the package's shell. */
async function leaveCopy(place: Place, volume: string): Promise<Row> {
  const pkg = packageOf(await receiptOfBuild())
  return withOptions(place, saved(volume), async (own) => {
    await installPrograms(own.runtime, [pkg])
    // Its own file has no contents before somebody starts it.
    await print(own)
    await own.sh(`cp /usr/bin/shell ${COPY}`)
    return rowOfShell()
  })
}
/** A later page, that knows nothing of the shell. What it prints, or how it ended, and what the page hears. */
async function runLater(place: Place, volume: string): Promise<readonly [string, string[]]> {
  const heard: string[] = []
  const options = { ...saved(volume), onError: heardIn(heard) }
  const printed = await withOptions(place, options, async (own) => {
    const refused = await runIn(own, COPY)
    if (refused !== REFUSED) return print(own, COPY)
    await untilHeard(heard)
    return refused
  })
  return [printed, heard]
}

export const rememberedCases: readonly PageCase[] = [
  {
    name: "a copy of a program that an earlier page has vouched for starts, and forks with copies that the page makes",
    right: [PRINTED, PRINTED, [TOOL], []],
    async got(place) {
      await leaveCopy(place, "remembered")
      const heard: string[] = []
      const options = { ...saved("remembered"), onError: heardIn(heard) }
      return withOptions(place, options, async (own) => {
        const { got, asked } = await asking(async () => [
          await print(own, COPY),
          await print(own, COPY),
        ])
        return [...got, asked.map(nameOf), heard]
      })
    },
  },
  {
    name: "a copy of a program of another kernel is refused with a reason, until that kernel is there again",
    right: [
      [REFUSED, [NO_RECEIPT]],
      [PRINTED, []],
    ],
    async got(place) {
      const row = await leaveCopy(place, "other-kernel")
      await write([{ ...row, tool: row.tool - 1 }])
      const other = await runLater(place, "other-kernel")
      await write([row])
      return [other, await runLater(place, "other-kernel")]
    },
  },
  {
    name: "without its databases a site still has its files, but knows no copies any more, and says so",
    right: [REFUSED, [NO_RECEIPT]],
    limitMs: 3 * STEP_MS,
    async got(place) {
      await inStep("the page that makes a copy", leaveCopy(place, "cleared"))
      await place.runtime.dispose()
      const clear = async (): Promise<void> => {
        for (const name of [PROGRAMS, SITE_SIGN]) await answerOf(indexedDB.deleteDatabase(name))
      }
      await inStep("the end of its databases", clear())
      return inStep("the later page", runLater(place, "cleared"))
    },
  },
  {
    name: "a page starts while its database doesn't answer, and knows the copies as soon as it does",
    right: ["up\n", REFUSED, PRINTED],
    async got(place) {
      await leaveCopy(place, "late-database")
      await place.runtime.dispose()
      const heard: string[] = []
      const options = { ...saved("late-database"), onError: heardIn(heard) }
      const held = await answerOf(indexedDB.open(PROGRAMS))
      // This waits until no other connection is left, and all that come later wait for it.
      const next = answerOf(indexedDB.open(PROGRAMS, held.version + 1))
      try {
        return await withOptions(place, options, async (own) => {
          const { out } = await own.sh("echo up")
          const refused = await runIn(own, COPY)
          held.close()
          ;(await next).close()
          while ((await runIn(own, COPY)) === REFUSED) await sleep(LOOK_MS)
          return [out, refused, await print(own, COPY)]
        })
      } finally {
        held.close()
      }
    },
  },
  {
    name: "a site keeps a limited number of programs, and lets those go that no page has vouched for longest",
    right: [MOST_ROWS, false, true],
    async got(place) {
      await place.runtime.dispose()
      const row = await leaveCopy(place, "many")
      const { sha256 } = row
      const old = await rowsOf(MOST_ROWS, row, ONE_DAY)
      old[0] = { ...old[0]!, day: 0 }
      await answerOf(indexedDB.deleteDatabase(PROGRAMS))
      await write(old)
      await leaveCopy(place, "many")
      const rows = await read()
      const has = (one: string): boolean => rows.some((row) => row.sha256 === one)
      return [rows.length, has(old[0]!.sha256), has(sha256)]
    },
  },
  {
    name: "a page with many receipts starts, however many programs the site knows from earlier pages",
    right: [MOST_ROWS, "up\n"],
    async got(place) {
      const row = await leaveCopy(place, "many-receipts")
      await place.runtime.dispose()
      await write(await rowsOf(MOST_ROWS, row, row.day))
      const receipt = await receiptOfBuild()
      const preparedReceipts = Array.from({ length: MANY_RECEIPTS }, (_, at) => ({
        ...receipt,
        output: { ...receipt.output, sha256: at.toString(16).padStart(row.sha256.length, "0") },
      }))
      const known = (await read()).length
      const options = { ...saved("many-receipts"), preparedReceipts }
      const { out } = await withOptions(place, options, (own) => own.sh("echo up"))
      // Its rows are as new as those of the next case, which would lose some of its own.
      await answerOf(indexedDB.deleteDatabase(PROGRAMS))
      return [known, out]
    },
  },
  {
    name: "two tabs can write the same programs at once, and no program from the volume is among them",
    right: [[true], 0, false],
    async got(place) {
      const row = await leaveCopy(place, "two-tabs")
      const stranger = new TextEncoder().encode("no program")
      const hash = await digestOf(stranger)
      await withOptions(place, saved("two-tabs"), async (own) => {
        await own.runtime.filesystem.writeFile("/work/other", stranger, PROGRAM)
        await runIn(own, "/work/other")
        await print(own, COPY)
      })
      const before = await read()
      await Promise.all([1, 2, 3, 4].map(() => write([row])))
      const after = await read()
      const same = after.filter(({ sha256 }) => sha256 === row.sha256)
      return [
        same.map(({ day }) => day === row.day),
        after.length - before.length,
        after.some(({ sha256 }) => sha256 === hash),
      ]
    },
  },
]
