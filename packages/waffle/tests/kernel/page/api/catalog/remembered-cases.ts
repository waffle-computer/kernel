/** Copies of a program on a saved volume, on later pages that have neither the program nor a receipt for it. */
import { installPrograms } from "../../../../../kernel/page/api/catalog.ts"
import { addPrograms, bookIn, MOST_ROWS, type Row } from "../../../../../kernel/page/remembered.ts"
import { done } from "../../../../../store/disk/database.ts"
import { SITE } from "../../../../../store/disk/disk-watch.ts"
import { type PageCase, type Place, sleep } from "../case.ts"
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

/** The site's database, as another tab has it open. */
async function withSite<T>(use: (site: IDBDatabase) => Promise<T>): Promise<T> {
  const opening = indexedDB.open(SITE)
  opening.onupgradeneeded = () => addPrograms(opening.result)
  const site = await done(opening)
  try {
    return await use(site)
  } finally {
    site.close()
  }
}
const read = (site: IDBDatabase): Promise<readonly Row[]> =>
  bookIn(Promise.resolve(site)).read() as Promise<readonly Row[]>
const write = (site: IDBDatabase, rows: readonly Row[]): Promise<void> =>
  bookIn(Promise.resolve(site)).write(rows)
/** A page writes its rows down while it goes on. */
async function rowOfShell(): Promise<Row> {
  const { sha256 } = (await receiptOfBuild()).output
  return withSite(async (site) => {
    while (true) {
      const row = (await read(site)).find((one) => one.sha256 === sha256)
      if (row) return row
      await sleep(LOOK_MS)
    }
  })
}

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
      await withSite((site) => write(site, [{ ...row, tool: row.tool - 1 }]))
      const other = await runLater(place, "other-kernel")
      await withSite((site) => write(site, [row]))
      return [other, await runLater(place, "other-kernel")]
    },
  },
  {
    name: "without its database a site knows no copies any more, and says so",
    right: [REFUSED, [NO_RECEIPT]],
    async got(place) {
      await leaveCopy(place, "cleared")
      await place.runtime.dispose()
      await done(indexedDB.deleteDatabase(SITE))
      return runLater(place, "cleared")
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
      return withSite(async (site) => {
        // This waits until no other connection is left, and all that come later wait for it.
        const next = done(indexedDB.open(SITE, site.version + 1))
        return withOptions(place, options, async (own) => {
          const { out } = await own.sh("echo up")
          const refused = await runIn(own, COPY)
          site.close()
          ;(await next).close()
          while ((await runIn(own, COPY)) === REFUSED) await sleep(LOOK_MS)
          return [out, refused, await print(own, COPY)]
        })
      })
    },
  },
  {
    name: "a site keeps a limited number of programs, and lets those go that no page has vouched for longest",
    right: [MOST_ROWS, false, true],
    async got(place) {
      await place.runtime.dispose()
      const { sha256, ...now } = await leaveCopy(place, "many")
      const old = await Promise.all(
        Array.from({ length: MOST_ROWS }, async (_, at): Promise<Row> => {
          const hash = await digestOf(new TextEncoder().encode(String(at)))
          return { ...now, sha256: hash, day: at === 0 ? 0 : ONE_DAY }
        }),
      )
      return withSite(async (site) => {
        await done(site.transaction("programs", "readwrite").objectStore("programs").clear())
        await write(site, old)
        await leaveCopy(place, "many")
        const rows = await read(site)
        const has = (one: string): boolean => rows.some((row) => row.sha256 === one)
        return [rows.length, has(old[0]!.sha256), has(sha256)]
      })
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
      return withSite(async (one) =>
        withSite(async (other) => {
          const before = await read(one)
          await Promise.all([one, other, one, other].map((site) => write(site, [row])))
          const after = await read(other)
          const same = after.filter(({ sha256 }) => sha256 === row.sha256)
          return [
            same.map(({ day }) => day === row.day),
            after.length - before.length,
            after.some(({ sha256 }) => sha256 === hash),
          ]
        }),
      )
    },
  },
]
