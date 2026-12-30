/** Tabs that are left, hidden or ended in the middle of something. None keeps the files from the others, and what is lost is told. */
import { waitForPageCondition } from "../../../testing/page-wait.ts"
import { isSilenced, silenceFirst } from "../runner/silent-worker.ts"
import type { Left, LeftOnDevice, State, Tab, Tabs } from "../runner/tabs.ts"

/** The disk Worker asks the browser about its file once a second. */
const BUSY_MS = 1300
/** So long nothing more is noted after the file was given up. */
const QUIET_MS = 300
/** Much longer than a page that is left may wait for its last commit. */
const LEFT_MS = 1000
const DISK_WORKER = "/disk-worker.js"
/** How a `SavesLost` begins. */
const HAS_LOST = "the disk has lost"
const MAY_HAVE_LOST = "the disk may have lost"
const PROGRAM_WORKER = "/worker.js"

async function loadAgain(t: Tabs, tab: Tab, volume: string): Promise<State> {
  await tab.page.reload()
  await t.ready(tab.page)
  await t.inTime("open again", tab.call("open", volume))
  return t.state(tab)
}
const tellsLoss = (story: readonly string[]): boolean =>
  story.length === 1 && story[0]!.includes("lost")

/** Each gets a volume of its own. */
export const TAB_LOSS_CASES: Readonly<Record<string, (t: Tabs, volume: string) => Promise<void>>> =
  {
    /**
     * In WebKit a Worker gets no answer from the browser while its page is busy. By then it may have asked whether the file is
     * still there. Only a slow device is a reason to give up: then the programs end, and what a sync has confirmed is there. It can be
     * slow for a moment only, so it is watched all the time.
     */
    async "left while the page is busy"(t, volume) {
      const tab = await t.open(volume)
      await t.record(tab)
      const before = await t.said(tab)
      const left = await t.inTime("leave", tab.call<LeftOnDevice>("leaveBusyOnDevice", BUSY_MS))
      await t.until(tab, "away")
      await tab.call("hidden", false)
      await t.until(tab, "leading")
      const { story } = await t.state(tab)
      const hasEnded = t.wasSlow(left) && t.gaveUp(left, story)
      const after = hasEnded ? await t.verify(tab) : await t.more(tab, before)
      const isRight = hasEnded ? after >= before : after > before && story.length === 0
      // While the program goes on, `isSaved` can be either.
      const isGone = await t.isNoteGone(tab)
      t.check(
        "a page that is left does not wait for a Worker that waits for the page",
        isRight && isGone,
        { ...left, before, after, story, isGone },
      )
      await tab.page.close()
    },
    /** Nobody else may wait for a tab that the browser stops in the middle of its start. */
    async "hidden while it starts"(t, volume) {
      const first = await t.bare()
      const hidden = await t.inTime("open and hide", first.call<string>("openAndHide", volume))
      const second = await t.open(volume)
      const two = await t.state(second)
      await t.sh(second, "echo there >there")
      await t.close(second)
      await first.call("hidden", false)
      await t.until(first, "leading")
      const [isRight, seen] = await t.keeps(first, "cat there", "there\n")
      const { story } = await t.state(first)
      t.check(
        "a tab that is hidden while it starts keeps nothing, and starts later",
        hidden === "away" && two.state === "leading" && isRight && story.length === 0,
        { hidden, second: two.state, ...seen, story },
      )
      await first.page.close()
    },
    /** What is lost was never on the disk, and the page hears that before it is gone. */
    async "closed on a disk that is too slow"(t, volume) {
      const tab = await t.bare()
      await tab.call("playDisk")
      await t.inTime("open", tab.call("open", volume))
      await t.sh(tab, "echo saved >saved; sync")
      await tab.call("holdDisk")
      await t.sh(tab, "echo late >late")
      await t.close(tab)
      const next = await t.open(volume)
      const { out } = await t.sh(next, "cat saved late")
      const left = await t.left(next)
      t.check(
        "a page that closes before its last changes are saved hears that, and what was synced is there",
        out === "saved\n" && left?.isSaved === false,
        { out, left },
      )
      await next.page.close()
    },
    /** Programs go on for a while in a hidden page. The browser ends it, and the person opens it again. */
    async "changed after the file was given up"(t, volume) {
      const tab = await t.open(volume)
      await t.sh(tab, "echo saved >saved")
      await tab.call("hidden", true)
      await t.until(tab, "away")
      await Bun.sleep(QUIET_MS)
      const early = await t.note(tab)
      await tab.call("hidden", false)
      await t.until(tab, "leading")
      await tab.call("begin", "while :; do echo more >>more; done")
      await tab.call("hidden", true)
      await t.until(tab, "away")
      const note = await t.noteSoon(tab)
      const { story } = await loadAgain(t, tab, volume)
      const cleared = await t.note(tab)
      // A reload can give up on this page's own last save and leave a fresh loss for the next page.
      const saved = await t.inTime("close", tab.call<boolean>("close"))
      const again = await loadAgain(t, tab, volume)
      t.check(
        "a page that ends while it is hidden says what was changed after it had given its file up, and only then",
        early === "" &&
          note.includes("lost") &&
          tellsLoss(story) &&
          cleared === "" &&
          saved &&
          again.story.length === 0,
        { early, note, story, cleared, saved, again: again.story },
      )
      await tab.page.close()
    },
    /** Somebody looks at both tabs, and the browser ends the one that has not got its file back yet. */
    async "changed while it waits for its file"(t, volume) {
      const [first, second] = [await t.open(volume), await t.open(volume)]
      await t.sh(first, "echo saved >saved")
      await first.call("hidden", true)
      await t.until(second, "leading")
      await first.call("hidden", false)
      const { state: waiting } = await t.state(first)
      const early = await t.note(first)
      await first.call("beginHere", "echo late >late")
      const note = await t.noteSoon(first)
      const { story } = await loadAgain(t, first, volume)
      t.check(
        "a page that ends while it waits for its file says what was changed meanwhile",
        waiting === "returning" && early === "" && note.includes("lost") && tellsLoss(story),
        { waiting, early, note, story },
      )
      await first.page.close()
      await second.page.close()
    },
    /** A tab that would keep its file while it is hidden, but can't save anything any more. */
    async "a store that fails for good on a computer"(t, volume) {
      for (const isHiddenFirst of [true, false]) {
        const first = await t.open(volume, { keepsWhenHidden: true })
        const second = await t.open(volume)
        await t.sh(first, "echo kept >kept; sync")
        if (isHiddenFirst) await first.call("hidden", true)
        await first.call("failStore")
        await first.call("begin", "echo lost >lost; sync")
        await t.noteSoon(first)
        await first.call("hidden", true)
        await t.until(second, "leading")
        const { out } = await t.sh(second, "cat kept")
        t.check(
          "a hidden tab on a computer gives its file up once its store has failed",
          out === "kept\n",
          { isHiddenFirst, out },
        )
        await first.page.close()
        await second.page.close()
      }
    },
    async "a store that fails for good"(t, volume) {
      const [first, second] = [await t.open(volume), await t.open(volume)]
      await t.sh(first, "echo kept >kept; sync")
      await first.call("failStore")
      const wrote = await t.sh(first, "echo lost >lost; sync; cat kept")
      await t.noteSoon(first)
      const one = await t.state(first)
      await first.call("hidden", true)
      await t.until(second, "leading")
      const { out } = await t.sh(second, "cat kept; ls")
      const { story } = await loadAgain(t, first, volume)
      const goesOn = one.state === "leading" && one.story.length === 1 && wrote.out === "kept\n"
      t.check(
        "a tab whose store failed says so and goes on, and gives its files to the next one",
        goesOn && out === "kept\nkept\n" && story.length === 1,
        { wrote, one, out, story },
      )
      await first.page.close()
      await second.page.close()
    },
    async "a disk Worker that never starts"(t, volume) {
      const tab = await t.bare()
      await silenceFirst(tab.page, DISK_WORKER)
      const from = Date.now()
      await t.inTime("open", tab.call("open", volume))
      const { state, story } = await t.state(tab)
      t.check(
        "a disk Worker that never starts is replaced, and the tab says so",
        state === "leading" && story.length === 1 && story[0]!.includes("nothing came"),
        { state, story, ms: Date.now() - from },
      )
      await tab.page.close()
    },
    /** The start waits for it for 20 seconds. Whoever gives that start up earlier must not wait for its end. */
    async "a program Worker that never starts"(t, volume) {
      const [first, closing] = [await t.bare(), await t.bare()]
      for (const [tab, name] of [
        [first, volume],
        [closing, `${volume}-closed`],
      ] as const) {
        await silenceFirst(tab.page, PROGRAM_WORKER)
        void tab.call("open", name).catch(() => undefined)
        await t.inTime("the Worker is ended", waitForPageCondition(tab.page, isSilenced))
      }
      const before = [(await t.state(first)).state, (await t.state(closing)).state]
      await first.call("hidden", true)
      await first.call("hidden", false)
      await t.until(first, "leading")
      const second = await t.open(volume)
      const { state: other } = await t.state(second)
      const isClosed = await t.inTime("close", closing.call<boolean>("close"))
      t.check(
        "a start that never ends holds up neither the next one nor who closes the tab",
        before.join() === "starting,starting" && other === "following" && isClosed,
        { before, other, isClosed },
      )
      for (const { page } of [first, second, closing]) await page.close()
    },
    /** Nobody hides it or closes it, so it has to notice by itself. */
    async "a program Worker that never starts in a tab that stays visible"(t, volume) {
      const tab = await t.bare()
      await silenceFirst(tab.page, PROGRAM_WORKER)
      const from = Date.now()
      await t.inTime("open", tab.call("open", volume))
      const { state, story } = await t.state(tab)
      const { out } = await t.sh(tab, "echo works")
      t.check(
        "a program Worker that never answers is replaced, and the start goes on",
        state === "leading" && out === "works\n" && story.length === 0,
        { state, out, story, ms: Date.now() - from },
      )
      await tab.page.close()
    },
    /** The last save can't get the lock that it needs, so the disk Worker ends before it. */
    async "left while it closes without a disk Worker"(t, volume) {
      const tab = await t.open(volume)
      await t.sh(tab, "echo saved >saved; sync")
      await t.inTime("stand still", tab.call("standStill", "echo late >late"))
      const closing = tab.call<boolean>("close")
      await tab.call("killDisk")
      await t.until(tab, "away", "closed")
      const left = await t.inTime("leave", tab.call<Left>("leaveBusy", 0))
      const note = await t.note(tab)
      const isClosed = await t.inTime("close", closing)
      const { story } = await loadAgain(t, tab, volume)
      const { out } = await t.sh(tab, "cat saved")
      t.check(
        "a page that is left while its tab closes says what went with the disk Worker",
        !left.isSaved &&
          !isClosed &&
          note.includes("lost") &&
          tellsLoss(story) &&
          out === "saved\n",
        { ...left, isClosed, note, story, out },
      )
      await tab.page.close()
    },
    /** One of its Workers never gives the lock back that the disk Worker needs for the last save, so that takes too long. */
    async "left while the disk takes too long"(t, volume) {
      const [first, second] = [await t.open(volume), await t.open(volume)]
      await t.sh(first, "echo saved >saved; sync")
      await t.inTime("stand still", first.call("standStill", "echo late >late"))
      const left = await t.inTime("leave", first.call<Left>("leaveBusy", 0))
      await t.until(second, "leading")
      const { out } = await t.sh(second, "cat saved")
      await second.page.close()
      await first.call("hidden", false)
      await t.until(first, "leading")
      const { story } = await t.state(first)
      t.check(
        "a page that is left on a slow disk does not keep the file, and says that its programs have ended",
        !left.isSaved && left.ms < LEFT_MS && out === "saved\n" && story.length === 1,
        { ...left, out, story },
      )
      await first.page.close()
    },
    /** The volume has less than was saved. Every tab says so once, also one that comes later. */
    async "saved changes that are missing"(t, volume) {
      const before = await t.open(volume)
      for (const name of ["one", "two", "three"]) await t.sh(before, `echo ${name} >${name}; sync`)
      await t.close(before)
      const bare = await t.bare()
      await t.inTime("lose a commit", bare.call("loseCommit", volume))
      const first = await t.open(volume)
      const second = await t.open(volume)
      const third = await t.open(volume)
      const tabs = [first, second, third]
      const heard = await Promise.all(tabs.map(({ call }) => call<string[]>("errors")))
      const isTold = heard.every((errors) => errors.length === 1 && errors[0]!.includes(HAS_LOST))
      t.check("each tab hears once that saved changes are missing", isTold, heard)
      await t.close(first)
      await t.until(second, "leading")
      const errors = await second.call<string[]>("errors")
      t.check("the next one that leads doesn't tell it again", errors.length === 1, errors)
    },
    /**
     * Nobody knows whether the last save before ever got to the disk, so the first tab that saves something writes it again. The
     * device doesn't give a page of it then, and the tab that follows hears that too.
     */
    async "saved changes that may be missing"(t, volume) {
      const before = await t.open(volume)
      await t.sh(before, "printf %08192d 0 >zeros; sync")
      await t.close(before)
      const first = await t.bare()
      await t.inTime("spoil a page", first.call("spoilPage", volume, "0".charCodeAt(0)))
      await t.inTime("open", first.call("open", volume))
      const second = await t.open(volume)
      await t.sh(first, "echo more >more; sync")
      const tabs = [first, second]
      const heard = await t.inTime(
        "each tab hears of it",
        Promise.all(tabs.map(({ call }) => call<string[]>("firstErrors"))),
      )
      const isTold = heard.every(
        (errors) => errors.length === 1 && errors[0]!.includes(MAY_HAVE_LOST),
      )
      const third = await t.open(volume)
      const later = await third.call<string[]>("errors")
      t.check("each tab hears once that saved changes may be missing", isTold, heard)
      t.check("a tab that comes later hears it too", later.length === 1, later)
    },
  }
