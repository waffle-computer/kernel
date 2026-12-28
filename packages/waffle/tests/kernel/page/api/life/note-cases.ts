/** What the next page tells of one that was closed before the disk had all of its changes. */
import { Sight } from "../../../../../kernel/page/api/life/parking.ts"
import type { PageCase, Place } from "../case.ts"
import { failStarts, reasons } from "./failing-starts.ts"
import { openBeside, sh } from "./in-page.ts"
import { FIRST, losingIn, type LosingPage, NextPage, notesOf, SECOND, type Told } from "./losing.ts"
import { Eyes, isVolumeFree, leftBy, until } from "./tools.ts"

/** What two pages hear that have the volume one after the other, once `leave` was done in a page that is closed then. */
async function toldAfter<T>(
  { runtime }: Place,
  volume: string,
  leave: (page: LosingPage) => Promise<T>,
  times: (left: T) => ConstructorParameters<typeof NextPage>[1],
): Promise<{ first: Told; second: Told; left: unknown }> {
  await runtime.dispose()
  const other = await openBeside()
  const all: Told[] = []
  const left = await leftBy(async () => {
    const done = await leave(losingIn(other.window))
    other.close()
    for (let page = 0; page < 2; page++) {
      const next = new NextPage(volume, times(done))
      all.push(await next.told())
      await next.runtime.dispose()
    }
  })
  return { first: all[0]!, second: all[1]!, left }
}
const nothing = (): undefined => undefined
/** By then a hidden page has written its note, if it writes one. */
const NOTED_MS = 500
/** More than a `Date` can hold. */
const NO_TIME = 1e300

const LOST = { heard: ["lost the last change of life-failed-flush"], found: FIRST }
const KEPT = { heard: [], found: FIRST + SECOND }
/** Nobody can say what a flush that has failed left on the disk. The next page sees it. */
const failedFlushes = [
  {
    disk: "failsWithoutIt",
    tells: "tells a loss, because the disk doesn't have it",
    first: LOST,
    second: { ...LOST, heard: [] },
  },
  {
    disk: "failsAndHasIt",
    tells: "tells nothing, because the disk has it",
    first: KEPT,
    second: KEPT,
  },
] as const
const failedFlushCases = failedFlushes.map(({ disk, tells, first, second }): PageCase => ({
  name: `the page after one whose last flush has failed ${tells}`,
  right: { first, second, left: {} },
  got: (place) =>
    toldAfter(
      place,
      "life-failed-flush",
      (page) => page.changeAndFail("life-failed-flush", disk),
      (times) => times,
    ),
}))

/** Nothing in such a page hears that it ends, as on a phone. */
const endedWhileHidden = (["hanging", "full"] as const).map((disk): PageCase => {
  const volume = `life-hidden-${disk}`
  return {
    name: `a hidden page that the browser ends without a word is told of too, when its disk is ${disk}`,
    right: {
      first: { heard: [`lost the last change of ${volume}`], found: FIRST },
      second: { heard: [], found: FIRST },
      left: {},
    },
    got: (place) =>
      toldAfter(
        place,
        volume,
        async (page) => {
          const eyes = new Eyes()
          const times = await page.change(volume, disk, eyes)
          eyes.see(Sight.Hidden)
          return times
        },
        (times) => times,
      ),
  }
})

/** The next start throws that away, so it is no loss. */
const refusedTemporary = (["ended without a word", "left"] as const).map((end): PageCase => ({
  name: `a hidden page whose full disk refuses only what is in /tmp has lost nothing. It is ${end}`,
  right: { first: { heard: [], found: FIRST }, second: { heard: [], found: FIRST }, left: {} },
  got: (place) => {
    const volume = `life-full-${end === "left" ? "left" : "ended"}`
    return toldAfter(
      place,
      volume,
      async (page) => {
        const eyes = new Eyes()
        const runtime = await page.start(volume, "full", eyes)
        await sh(runtime, "echo saved >/work/first; sync")
        await sh(runtime, `echo ${SECOND.trim()} >/tmp/scratch`)
        eyes.see(Sight.Hidden)
        await until(() => isVolumeFree(volume))
        // It notes what the last save has left out a moment after that.
        await until(() => notesOf(volume).length > 0, NOTED_MS)
        if (end === "left") eyes.see(Sight.Left)
      },
      nothing,
    )
  },
}))
const hiddenCases = endedWhileHidden.concat(refusedTemporary)

export const noteCases: readonly PageCase[] = failedFlushCases.concat(hiddenCases, [
  {
    name: "the page after one that was closed before the disk had its last change says so, once",
    right: {
      first: { heard: ["lost the last change of life-unsaved"], found: FIRST },
      second: { heard: [], found: FIRST },
      left: {},
    },
    got: (place) =>
      toldAfter(
        place,
        "life-unsaved",
        (page) => page.change("life-unsaved", "hanging"),
        (times) => times,
      ),
  },
  {
    // Chromium lets a disk Worker go on for two seconds after its page. The other browsers end it at once.
    name: "a change that the disk gets after its page was closed is told only when it is missing",
    right: [true, [], {}],
    async got(place) {
      const { first, second, left } = await toldAfter(
        place,
        "life-late",
        (page) => page.change("life-late", "slow"),
        (times) => times,
      )
      const right: readonly Told[] = [
        { heard: [], found: FIRST + SECOND },
        { heard: ["lost the last change of life-late"], found: FIRST },
      ]
      const isRight = right.some((one) => JSON.stringify(one) === JSON.stringify(first))
      return [isRight || first, second.heard, left]
    },
  },
  {
    // On a busy computer everything can be saved before the page is hidden, and then it notes nothing.
    name: "a hidden page has no note left once everything is saved",
    right: [true, { heard: [], found: FIRST + SECOND }],
    async got({ runtime }) {
      await runtime.dispose()
      const volume = "life-hidden-slow"
      const other = await openBeside()
      const eyes = new Eyes()
      const times = await losingIn(other.window).change(volume, "slow", eyes)
      eyes.see(Sight.Hidden)
      await until(() => isVolumeFree(volume))
      const isGone = await until(() => notesOf(volume).length === 0)
      other.close()
      const next = new NextPage(volume, times)
      try {
        return [isGone, await next.told()]
      } finally {
        await next.runtime.dispose()
      }
    },
  },
  {
    name: "a page that was closed right after its start has lost nothing, although its disk has saved nothing",
    right: { first: { heard: [], found: "" }, second: { heard: [], found: "" }, left: {} },
    got: (place) =>
      toldAfter(
        place,
        "life-only-started",
        async (page) => void (await page.start("life-only-started", "dead")),
        nothing,
      ),
  },
  {
    name: "a page that was closed when only /tmp had something new has lost nothing",
    right: { first: { heard: [], found: FIRST }, second: { heard: [], found: FIRST }, left: {} },
    got: (place) =>
      toldAfter(
        place,
        "life-only-tmp",
        async (page) => {
          const runtime = await page.start("life-only-tmp", "hanging")
          await sh(runtime, "echo saved >/work/first; sync")
          await sh(runtime, `echo ${SECOND.trim()} >/tmp/scratch`)
        },
        nothing,
      ),
  },
  {
    name: "a loss is told by the first page that starts, however many starts have failed before",
    right: [reasons, { heard: ["lost the last change of life-failed-starts"], found: FIRST }],
    async got({ runtime }) {
      await runtime.dispose()
      const volume = "life-failed-starts"
      const other = await openBeside()
      const times = await losingIn(other.window).change(volume, "hanging")
      other.close()
      const said = await failStarts(volume, () => Promise.resolve())
      const next = new NextPage(volume, times)
      try {
        return [said, await next.told()]
      } finally {
        await next.runtime.dispose()
      }
    },
  },
  {
    name: "a note that says no time stops no start, and goes away",
    right: { heard: [], found: "" },
    async got({ runtime }) {
      await runtime.dispose()
      const volume = "life-no-time"
      const about = { volume: "x", isOnDisk: false, isGivenUp: true, last: "9".repeat(19) }
      const notes = [
        { ...about, since: 1, left: NO_TIME },
        { ...about, since: NO_TIME, left: 1 },
      ]
      for (const [at, note] of notes.entries())
        localStorage.setItem(`waffle-unsaved:nobody:${at}:${volume}`, JSON.stringify(note))
      const next = new NextPage(volume)
      try {
        return await next.told()
      } finally {
        await next.runtime.dispose()
      }
    },
  },
  {
    name: "a page that was closed before its workspace was saved for the first time has lost everything",
    right: {
      first: { heard: ["lost everything of life-never-saved"], found: "" },
      second: { heard: [], found: "" },
      left: {},
    },
    got: (place) =>
      toldAfter(
        place,
        "life-never-saved",
        async (page) => {
          const runtime = await page.start("life-never-saved", "dead")
          await sh(runtime, "echo never >/work/first")
        },
        nothing,
      ),
  },
  {
    name: "a page that has the workspace hears it when the one before it is closed, and not while that one can come back",
    right: [[], true, { heard: ["lost the last change of life-given-up"], found: FIRST }],
    async got({ runtime }) {
      await runtime.dispose()
      const volume = "life-given-up"
      const other = await openBeside()
      const eyes = new Eyes()
      const times = await losingIn(other.window).change(volume, "full", eyes)
      eyes.see(Sight.Hidden)
      await until(() => isVolumeFree(volume))
      const next = new NextPage(volume, times)
      try {
        await next.runtime.filesystem.ready()
        eyes.see(Sight.Left)
        const isNoted = await until(() => notesOf(volume).length > 0)
        await sh(next.runtime, "sync")
        const early = next.heard.slice()
        other.close()
        return [early, isNoted, await next.told()]
      } finally {
        await next.runtime.dispose()
      }
    },
  },
])
