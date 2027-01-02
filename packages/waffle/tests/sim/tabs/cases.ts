/** Short histories of what was wrong once, and of what a person would try first. */
import { Act, type Step, type TabsInput } from "./acts.ts"
import { Engine } from "./browser/browser.ts"
import { FILES_GONE, LATE_QUESTION, TabsExcuse as Excuse, TabsWitness as Witness } from "./names.ts"

const PHONE = { parks: true, isNewer: false, startsHidden: false } as const
const DESKTOP = { ...PHONE, parks: false } as const
const step = (act: Act, tab: number, waitMs = 0, detail = 0): Step => ({ act, tab, detail, waitMs })
/** Long enough for everything that is under way. */
const REST_MS = 6000

const phone = (...steps: readonly Step[]): TabsInput => ({
  engine: Engine.WebKit,
  tabs: [PHONE, PHONE],
  steps: [step(Act.WRITE, 0, REST_MS)].concat(steps),
})

/** What was wrong once. */
export const repairedCases: Readonly<Record<string, TabsInput>> = {
  // The first page is busy, so the second tab's disk Worker waits in line for the volume. It gets that when the first page has crashed, and
  // its sign is from the middle of the clear. The files go when it has listed the folder and asks for its sign once more. If it then makes
  // its file, in the folder from before, the browser refuses the site's files to the third tab.
  "a clear that takes the files after a disk Worker with a new sign has listed the folder": {
    engine: Engine.Chromium,
    tabs: [DESKTOP],
    steps: [
      step(Act.WRITE, 0, 1000),
      step(Act.STALL, 0, 0, 1),
      step(Act.OPEN, 0, 170, 1),
      step(Act.CRASH, 0, 160),
      step(Act.CLEAR, 0, REST_MS),
      step(Act.OPEN, 0, REST_MS, 1),
    ],
  },
  // Chromium keeps the folder and the locks, and the disk Worker's sign is from the middle of the clear.
  "a clear that takes only the files while the disk Worker opens the volume": {
    engine: Engine.StuckChromium,
    tabs: [DESKTOP],
    steps: [step(Act.WRITE, 0), step(Act.CLEAR, 0, REST_MS)],
  },
  // It asks at once, and is busy when the answer comes. The first tab has given the volume up by then, and had it last between two looks.
  "a new tab that hears late who had the volume as it was opened": {
    engine: Engine.Chromium,
    tabs: [PHONE],
    steps: [
      step(Act.WRITE, 0),
      step(Act.OPEN, 0, 0, 1),
      step(Act.HIDE, 0),
      step(Act.STALL, 1, REST_MS),
    ],
  },
  // Chromium never ends the disk Worker of the first tab, whose page is closed after the clear. Both new tabs come after that, and so close
  // together that each has a disk Worker in line. A tab that has followed the first one since before is another matter: it has none.
  "two new tabs after a clear that both start a disk Worker behind one that never ends": {
    engine: Engine.StuckChromium,
    tabs: [DESKTOP],
    steps: [
      step(Act.WRITE, 0, REST_MS),
      // So its disk Worker doesn't close the file by itself.
      step(Act.SUSPEND, 0, 600),
      step(Act.CLEAR, 0, 600),
      step(Act.CRASH, 0, 30),
      step(Act.OPEN, 0, 60, 1),
      step(Act.OPEN, 0, 2 * REST_MS, 1),
    ],
  },
  // The browser keeps the second tab for the way back, and stops the first one with the volume. The third one gets in line for that.
  "a new tab in line behind a stopped one, beside a page that is kept": {
    engine: Engine.Chromium,
    tabs: [DESKTOP, DESKTOP],
    steps: [
      step(Act.WRITE, 0, REST_MS),
      step(Act.KEEP, 1, 1500),
      step(Act.SUSPEND, 0, 1500),
      step(Act.OPEN, 0, 2 * REST_MS, 1),
      step(Act.SHOW, 0, REST_MS),
    ],
  },
  // The browser suspends the first tab in the middle of a save. Its page has no locks then, and its disk Worker still has all of them.
  "a new tab beside a page that WebKit has suspended during a save": {
    engine: Engine.WebKit,
    tabs: [DESKTOP],
    steps: [
      step(Act.WRITE, 0, REST_MS),
      step(Act.SUSPEND, 0, 600),
      step(Act.OPEN, 0, 3000, 1),
      step(Act.SHOW, 0, REST_MS),
    ],
  },
  "a new visitor after a clear beside a page that WebKit has suspended during a save": {
    engine: Engine.WebKit,
    tabs: [DESKTOP],
    steps: [
      step(Act.WRITE, 0, REST_MS),
      step(Act.SUSPEND, 0, 600),
      step(Act.CLEAR, 0, 600),
      step(Act.OPEN, 0, 3000, 1),
      step(Act.SHOW, 0, REST_MS),
    ],
  },
  // The second tab follows. Its page is busy when the first one is hidden and seen again.
  "a tab that comes back while the one in line is busy": phone(
    step(Act.STALL, 1, 0, 1),
    step(Act.HIDE, 0, 600),
    step(Act.SHOW, 0, REST_MS),
  ),
  // The first tab is opened in the background, and its page is busy at once. The browser looks often whether it can stop it.
  "a hidden tab that is stopped while it looks whether the volume is free": {
    engine: Engine.Chromium,
    tabs: [{ ...PHONE, startsHidden: true }, PHONE],
    steps: [step(Act.PUBLISH, 1, 3)]
      .concat(Array.from({ length: 8 }, () => step(Act.SUSPEND, 0)))
      .concat(step(Act.STALL, 0, 2 * REST_MS, 1)),
  },
  // The first tab is stopped as before, with the lock that says whether anybody has the volume. The second one leads all the same, and a
  // third one follows it, and leads when the second one is gone.
  "a page that is stopped while it looks keeps nobody out": {
    engine: Engine.Chromium,
    tabs: [{ ...PHONE, startsHidden: true }, PHONE],
    steps: [step(Act.PUBLISH, 1, 3)]
      .concat(Array.from({ length: 8 }, () => step(Act.SUSPEND, 0)))
      .concat(
        step(Act.STALL, 0, REST_MS, 1),
        step(Act.OPEN, 1, 2 * REST_MS, 1),
        step(Act.CRASH, 1, 2 * REST_MS),
      ),
  },
  // The browser keeps the first page for the way back. Somebody opens the site anew, and nobody has the volume then.
  "a new tab beside a page that the browser keeps": {
    engine: Engine.Chromium,
    tabs: [DESKTOP],
    steps: [
      step(Act.WRITE, 0, REST_MS),
      step(Act.KEEP, 0, REST_MS),
      step(Act.OPEN, 0, REST_MS, 1),
      step(Act.SHOW, 0, REST_MS),
    ],
  },
  // The browser keeps the first page for the way back. The second tab leads, and leaves the workspace.
  "a tab that leaves beside a page that the browser keeps": {
    engine: Engine.Chromium,
    tabs: [DESKTOP, DESKTOP],
    steps: [
      step(Act.WRITE, 0, REST_MS),
      step(Act.KEEP, 0, REST_MS),
      step(Act.LEAVE, 1, REST_MS),
      step(Act.SHOW, 0, REST_MS),
    ],
  },
  // The first tab is hidden while it starts, and the browser takes long to end its disk Worker. It stops the page a second later.
  "a page that is stopped as it takes the lock from its dead disk Worker": {
    engine: Engine.Chromium,
    tabs: [PHONE, PHONE],
    steps: [
      step(Act.PUBLISH, 1, 25),
      step(Act.HIDE, 0, 925),
      step(Act.SUSPEND, 0, 2 * REST_MS),
      step(Act.SHOW, 0, REST_MS),
    ],
  },
  // The first tab gives its volume up and takes it back, and has another turn then. The second one was hidden meanwhile and is seen again.
  // It has to hear when that turn is over, too.
  "a tab in line whose leader has had two turns": {
    engine: Engine.Chromium,
    tabs: [PHONE],
    steps: [
      step(Act.WRITE, 0, REST_MS),
      step(Act.OPEN, 0, 1500, 1),
      step(Act.HIDE, 1, 600),
      step(Act.HIDE, 0, 1500),
      step(Act.SHOW, 0, 1500),
      step(Act.SHOW, 1, 1500),
      step(Act.CRASH, 0, 2 * REST_MS),
    ],
  },
  // The first tab waits for its volume, which the second one has. Both are hidden, and the browser stops the first one.
  "a tab that is hidden just as its turn for the volume comes": phone(
    step(Act.HIDE, 0, 1500),
    step(Act.SHOW, 0, 300),
    step(Act.HIDE, 1, 1),
    step(Act.SUSPEND, 0, 2 * REST_MS),
  ),
  // The first tab starts, is hidden, and loses its disk Worker.
  "a start that is given up just as its disk Worker ends": {
    engine: Engine.WebKit,
    tabs: [PHONE, PHONE],
    steps: [step(Act.PUBLISH, 1, 80), step(Act.HIDE, 0), step(Act.CRASH_DISK, 0, REST_MS)],
  },
  "a clear while a tab opens its volume": {
    engine: Engine.Chromium,
    tabs: [DESKTOP, DESKTOP],
    steps: [step(Act.PUBLISH, 1, 30), step(Act.CLEAR, 0, REST_MS)],
  },
  // WebKit has the same error for the old file for ever.
  "a clear while a tab opens its volume, in WebKit": {
    engine: Engine.WebKit,
    tabs: [DESKTOP],
    steps: [step(Act.PUBLISH, 0, 45), step(Act.CLEAR, 0, 2 * REST_MS)],
  },
  "a clear before the runtime of a tab has looked at the site's databases": {
    engine: Engine.Chromium,
    tabs: [DESKTOP, DESKTOP],
    steps: [step(Act.PUBLISH, 1, 5), step(Act.CLEAR, 0, REST_MS)],
  },
  // The site is loaded anew after the clear.
  "a clear while a tab looks for the site's folder, and a new visitor": {
    engine: Engine.Chromium,
    tabs: [DESKTOP],
    steps: [step(Act.PUBLISH, 0, 18), step(Act.CLEAR, 0, 2 * REST_MS, 2)],
  },
  // Somebody opens a second tab, and is back in the first one before that has done its last save. The second one is in line then.
  "a tab that is hidden and seen again during its last save": {
    engine: Engine.WebKit,
    tabs: [PHONE],
    steps: [
      step(Act.PUBLISH, 0, REST_MS),
      step(Act.WRITE, 0, 3),
      step(Act.HIDE, 0),
      step(Act.OPEN, 0, 350, 1),
      step(Act.SHOW, 0, REST_MS),
    ],
  },
  // The first tab's runtime takes a moment to start.
  "a tab that is left while its runtime starts": {
    engine: Engine.Chromium,
    tabs: [DESKTOP, DESKTOP],
    steps: [step(Act.PUBLISH, 1, 30), step(Act.KEEP, 0, REST_MS)],
  },
  // The first tab's page is busy. A third tab asks who leads, and the first one answers it only after it has lost its disk Worker.
  "a word of the last leader after the next one has come": {
    engine: Engine.WebKit,
    tabs: [DESKTOP, DESKTOP],
    steps: [
      step(Act.PUBLISH, 0, 3000),
      step(Act.STALL, 0, 100, 2),
      step(Act.OPEN, 0, 600, 1),
      step(Act.CRASH_DISK, 0, 9000),
    ],
  },
  // The first tab answers the second one late. That one's page is busy by then, and its Worker gets the volume when the first is hidden.
  "a word of the last leader for a tab that has the lock already": {
    engine: Engine.Chromium,
    tabs: [PHONE],
    steps: [
      step(Act.PUBLISH, 0, REST_MS),
      step(Act.STALL, 0),
      step(Act.OPEN, 0, 290, 1),
      step(Act.STALL, 1, 1000, 1),
      step(Act.HIDE, 0, 2 * REST_MS),
    ],
  },
  // Both are hidden, and the second one has written last. Both are seen again. The first one gets its volume, finds that out, and its
  // Worker is ended, which takes a while. The second one has the lock then, but can't open the file. It is hidden and stopped.
  "a tab that is hidden again and stopped with the lock and without its file": phone(
    step(Act.HIDE, 0, 1500),
    step(Act.WRITE, 1, 1500),
    step(Act.HIDE, 1, 1500),
    step(Act.SHOW, 0, 300),
    step(Act.SHOW, 1, 1000),
    step(Act.SUSPEND, 1, REST_MS),
  ),
  // The first tab has given its volume to the second one. It asks for it, and is hidden and stopped before it has it.
  "a tab that is hidden again and stopped before it has its volume back": phone(
    step(Act.HIDE, 0, 1500),
    step(Act.SHOW, 0, 150),
    step(Act.SUSPEND, 0, 600),
    step(Act.CLOSE, 1, REST_MS),
  ),
  // The first tab is hidden from the start. The site is loaded anew after the clear, with other locks. A third tab asks who leads, just
  // before the browser stops the first one. That one hears the answer, and looks at its own lock, which is free.
  "a hidden page that hears a leader and is stopped before it has looked at the lock": {
    engine: Engine.Chromium,
    tabs: [{ ...PHONE, startsHidden: true }],
    steps: [
      step(Act.WRITE, 0, 1000),
      step(Act.CLEAR, 0, 3000, 2),
      step(Act.SUSPEND, 0, 75),
      step(Act.OPEN, 0, REST_MS, 1),
    ],
  },
  // The first tab starts during the clear, and the second one follows it. The site is loaded anew after that, with other locks.
  "a tab from before a clear that hears a leader from after it": {
    engine: Engine.Chromium,
    tabs: [DESKTOP, DESKTOP],
    steps: [step(Act.CLEAR, 0, 3 * REST_MS, 2)],
  },
  // The browser keeps the first page for the way back. The second one is in the background, and hears after the clear that a new page
  // leads. It has to ask whether that is so, and then the browser ends the first page. Nothing is lost: the clear has taken its files.
  "a tab that asks for all locks beside a page from before a clear": {
    engine: Engine.Chromium,
    tabs: [DESKTOP, { ...DESKTOP, startsHidden: true }],
    steps: [
      step(Act.KEEP, 0, REST_MS),
      step(Act.CLEAR, 0, 30),
      step(Act.SWITCH, 2, 150),
      step(Act.CLEAR, 0, REST_MS),
    ],
  },
  // The second tab has the volume. The first one wants it back, is refused after a second, and leaves just then.
  "a tab that is refused its volume and leaves just then": {
    engine: Engine.WebKit,
    tabs: [PHONE],
    steps: [
      step(Act.PUBLISH, 0, REST_MS),
      step(Act.HIDE, 0),
      step(Act.OPEN, 0, REST_MS, 1),
      step(Act.SHOW, 0, 1200),
      step(Act.LEAVE, 0, REST_MS),
    ],
  },
  // The simulator was wrong here. It also ended the Worker between its message and the page's look at that, and such an end is missed only
  // after 20 s, by design.
  "a disk Worker that is ended around the time its page hears of it": {
    engine: Engine.WebKit,
    tabs: [DESKTOP],
    steps: [step(Act.PUBLISH, 0), step(Act.CRASH_DISK, 0, REST_MS)],
  },
}

/** Each comes to a state that hardly any seed reaches. */
export const rareCases: Readonly<Record<string, { input: TabsInput; state: Witness }>> = {
  // Chromium has stopped the first tab, and its disk Worker keeps the lock that it had before the clear. The new tab gets another one.
  "a new tab after a clear beside a stopped one that led": {
    state: Witness.OLD_AND_NEW,
    input: {
      engine: Engine.Chromium,
      tabs: [DESKTOP],
      steps: [
        step(Act.PUBLISH, 0, REST_MS),
        step(Act.SUSPEND, 0, REST_MS),
        step(Act.CLEAR, 0, REST_MS, 2),
        step(Act.SHOW, 0, REST_MS),
      ],
    },
  },
}

/** Something that the trace of a run says, or a part of it. */
export type Fact = Readonly<Record<string, string | boolean>>
interface ExcusedCase {
  readonly input: TabsInput
  readonly excuse: Excuse
  /** The tab that is excused. */
  readonly who: string
  /** What has to come before that, in this order and in one run. The same exception can have other reasons too. */
  readonly after: readonly Fact[]
}
/**
 * The first tab is stopped while its disk Worker opens the volume. The site is cleared and loaded anew, and the new tab makes its file. Then
 * somebody looks at the first tab again.
 */
const STOPPED_AS_IT_ASKS: TabsInput = {
  engine: Engine.Chromium,
  tabs: [DESKTOP],
  steps: [
    step(Act.WRITE, 0, 23),
    step(Act.SUSPEND, 0, 318),
    step(Act.CLEAR, 0, 3000, 2),
    step(Act.SHOW, 0, REST_MS),
  ],
}
/** No fault, but some run of each comes to an exception. Without that one it would be a fault in the eyes of a rule. */
export const excusedCases = {
  // The disk takes longer for one save than the page may stand still, and the clear gives its Worker something to ask after that.
  "a tab that is stopped when its disk Worker is just done with a save": {
    excuse: Excuse.JUST_SAVED,
    who: "a#1",
    after: [{ act: Act.KEEP }, FILES_GONE, { freeze: "a-disk#1" }],
    input: {
      engine: Engine.Chromium,
      tabs: [DESKTOP],
      steps: [step(Act.PUBLISH, 0, 190), step(Act.KEEP, 0, 150), step(Act.CLEAR, 0, REST_MS)],
    },
  },
  // The page is gone, but not yet its disk Worker. That one breaks Chromium's files for the site, and the next tab is refused them.
  "a clear while the disk Worker of a crashed page opens the volume": {
    excuse: Excuse.BROKEN_FILES,
    who: "a#2",
    after: [
      { act: Act.CRASH },
      FILES_GONE,
      { breaks: "a-disk#1", isInTime: true },
      { refused: "a-disk#2" },
    ],
    input: {
      engine: Engine.Chromium,
      tabs: [DESKTOP],
      steps: [step(Act.PUBLISH, 0), step(Act.CRASH, 0, 3), step(Act.CLEAR, 0, REST_MS, 2)],
    },
  },
  // The old tab's disk Worker breaks the files by such a question, and a new tab is refused them. Before that one can say so, the second
  // clear is over.
  "a second clear before a tab can say that the first one has broken the files": {
    excuse: Excuse.BROKEN_FILES,
    who: "a#2",
    after: [
      FILES_GONE,
      { breaks: "a-disk#1", isInTime: true },
      { refused: "a-disk#2" },
      FILES_GONE,
    ],
    input: {
      engine: Engine.Chromium,
      tabs: [DESKTOP],
      steps: [step(Act.PUBLISH, 0), step(Act.CLEAR, 0, 980, 2), step(Act.CLEAR, 0, REST_MS)],
    },
  },
  "a question from before a clear that is answered only after a new tab has made its file": {
    excuse: Excuse.DELETED_FILES,
    who: "a#1",
    after: [
      { freeze: "a-disk#1" },
      FILES_GONE,
      { thaw: "a-disk#1" },
      { deletes: "a-disk#1", isInTime: true },
    ],
    input: STOPPED_AS_IT_ASKS,
  },
} as const satisfies Readonly<Record<string, ExcusedCase>>

/** Beside that exception: the same history, but the disk Worker asks only when somebody looks at its tab again. */
export const faultsBesideAnException: Readonly<Record<string, TabsInput>> = {
  "opens-a-file-long-after-it-was-found": STOPPED_AS_IT_ASKS,
}
/** What some run has to show of a planted fault, where the rule alone would not tell which check has found it. */
export const FAULT_CAUSE: Readonly<Record<string, string>> = {
  "opens-a-file-long-after-it-was-found": LATE_QUESTION,
}

/** The same faults in a site whose data was cleared before. The pages are all from after that. */
export const faultsAfterAClear: Readonly<Record<string, TabsInput>> = {
  // The old page is closed. The browser keeps the first new one for the way back, and the second new one loses its disk Worker.
  "asks-although-its-disk-worker-is-gone": {
    engine: Engine.Chromium,
    tabs: [DESKTOP],
    steps: [
      step(Act.CLEAR, 0, REST_MS, 2),
      step(Act.CLOSE, 0, 1500),
      step(Act.OPEN, 0, REST_MS, 1),
      step(Act.KEEP, 0, REST_MS),
      step(Act.CRASH_DISK, 1, REST_MS),
    ],
  },
}

/** Planted faults right beside an exception, or that take a rare history, each with a history that has to find it. */
export const faultCases: Readonly<Record<string, TabsInput>> = {
  "makes-its-file-after-a-look-at-the-sign-alone":
    repairedCases[
      "a clear that takes the files after a disk Worker with a new sign has listed the folder"
    ]!,
  "compares-only-the-folder":
    repairedCases["a clear that takes only the files while the disk Worker opens the volume"]!,
  // The first tab is opened in the background, and its page is busy while it looks. The browser stops it as soon as it is not busy any more.
  "looks-at-the-volume-by-asking-for-it": {
    engine: Engine.Chromium,
    tabs: [{ ...PHONE, startsHidden: true }, PHONE],
    steps: [step(Act.PUBLISH, 1, 22), step(Act.SUSPEND, 0), step(Act.STALL, 0, 2 * REST_MS, 1)],
  },
  "waits-for-a-page-that-looks":
    repairedCases["a page that is stopped while it looks keeps nobody out"]!,
  "looks-at-all-locks-when-it-joins":
    repairedCases["a new tab beside a page that the browser keeps"]!,
  // The browser keeps the first page for the way back. The second tab leads, and loses its disk Worker.
  "asks-although-its-disk-worker-is-gone": {
    engine: Engine.Chromium,
    tabs: [DESKTOP, DESKTOP],
    steps: [
      step(Act.WRITE, 0, REST_MS),
      step(Act.KEEP, 0, REST_MS),
      step(Act.CRASH_DISK, 1, REST_MS),
    ],
  },
  // The browser stops the first tab with the volume, and a new one waits for it.
  "says-nothing-of-a-silent-leader": {
    engine: Engine.Chromium,
    tabs: [DESKTOP],
    steps: [
      step(Act.WRITE, 0, REST_MS),
      step(Act.SUSPEND, 0, 1500),
      step(Act.OPEN, 0, 2 * REST_MS, 1),
      step(Act.SHOW, 0, REST_MS),
    ],
  },
  // The same page of the first tab is kept. Another one is hidden while it starts, and is busy for longer than its disk Worker lives.
  "asks-long-after-its-disk-worker-is-gone": {
    engine: Engine.Chromium,
    tabs: [DESKTOP, PHONE],
    steps: [
      step(Act.WRITE, 0, REST_MS),
      step(Act.KEEP, 0, REST_MS),
      step(Act.CRASH, 1, 3000),
      step(Act.OPEN, 1, 40, 1),
      step(Act.HIDE, 1, 300),
      step(Act.STALL, 1, 9000, 1),
      step(Act.SHOW, 1, REST_MS),
    ],
  },
  // The first tab is hidden while it starts, and stopped. The browser takes long to end its disk Worker, so the page takes the volume away
  // from it, just as the second tab gets it.
  "does-not-notice-that-its-volume-was-taken": {
    engine: Engine.WebKit,
    tabs: [PHONE, PHONE],
    steps: [step(Act.PUBLISH, 1, 25), step(Act.SUSPEND, 0, 2000), step(Act.SHOW, 0, REST_MS)],
  },
  // The same in a page that the browser keeps for the way back.
  "takes-a-lock-without-saying-so": {
    engine: Engine.WebKit,
    tabs: [DESKTOP, DESKTOP],
    steps: [step(Act.PUBLISH, 1, 25), step(Act.KEEP, 0, 2000), step(Act.SHOW, 0, REST_MS)],
  },
  // As above, but the browser stops the page a little later.
  "keeps-the-lock-that-it-took": {
    engine: Engine.Chromium,
    tabs: [PHONE, PHONE],
    steps: [
      step(Act.PUBLISH, 1, 25),
      step(Act.HIDE, 0, 1000),
      step(Act.SUSPEND, 0, REST_MS),
      step(Act.SHOW, 0, REST_MS),
    ],
  },
  // The first page asks who has the volume, is busy for longer than its disk Worker lives, and takes the lock after that.
  "goes-by-an-old-look": {
    engine: Engine.Chromium,
    tabs: [PHONE, PHONE],
    steps: [
      step(Act.PUBLISH, 1, 25),
      step(Act.HIDE, 0, 1010),
      step(Act.STALL, 0, 9000, 1),
      step(Act.SHOW, 0, REST_MS),
    ],
  },
  // The second tab follows the first one, which is stopped just as it takes the locks from its disk Worker.
  "waits-only-for-the-turn-of-its-leader": {
    engine: Engine.Chromium,
    tabs: [PHONE, PHONE],
    steps: [
      step(Act.PUBLISH, 1, 80),
      step(Act.HIDE, 0, 925),
      step(Act.SUSPEND, 0, 2 * REST_MS),
      step(Act.SHOW, 0, REST_MS),
    ],
  },
  // A clear while the disk Worker of a new page looks for the volume's file, and one more tab after that.
  "asks-for-its-file-long-after-its-look": {
    engine: Engine.Chromium,
    tabs: [DESKTOP],
    steps: [step(Act.PUBLISH, 0, 60), step(Act.CLEAR, 0, REST_MS), step(Act.OPEN, 0, REST_MS, 1)],
  },
  // The second tab takes over from the first one. The site is cleared and loaded anew before it opens the file.
  "opens-a-file-long-after-it-was-found": {
    engine: Engine.Chromium,
    tabs: [DESKTOP, DESKTOP],
    steps: [
      step(Act.WRITE, 0, REST_MS),
      step(Act.CRASH, 0, 300),
      step(Act.CLEAR, 0, 2 * REST_MS, 2),
    ],
  },
  // As in the history of the exception, but the page is kept a moment later. Then the browser stops it some time after the save.
  "keeps-the-volume-after-its-last-save": {
    engine: Engine.Chromium,
    tabs: [DESKTOP],
    steps: [step(Act.PUBLISH, 0, 230), step(Act.KEEP, 0, 150), step(Act.CLEAR, 0, REST_MS)],
  },
  "leaves-the-volume-with-a-stopped-page":
    repairedCases["a page that is stopped as it takes the lock from its dead disk Worker"]!,
  "sleeps-on-a-lock-that-came-too-late":
    repairedCases["a tab that is hidden just as its turn for the volume comes"]!,
  // The browser keeps the first page for the way back. It comes back long after its last save, and the second one has the volume.
  "leads-before-it-has-its-volume-back": {
    engine: Engine.Chromium,
    tabs: [DESKTOP, DESKTOP],
    steps: [step(Act.WRITE, 0, REST_MS), step(Act.KEEP, 0, REST_MS), step(Act.SHOW, 0, REST_MS)],
  },
  // The first tab comes back, finds that the second one has written, and begins a new runtime. The clear comes when that is ready.
  "leads-after-a-clear": phone(
    step(Act.HIDE, 0, 1500),
    step(Act.WRITE, 1, 1500),
    step(Act.HIDE, 1, 1500),
    step(Act.SHOW, 0, REST_MS),
    step(Act.CLEAR, 0, REST_MS),
  ),
  // The first tab is hidden and stopped while its runtime starts, for longer than the last save may take.
  "waits-on-after-its-disk-worker-is-gone": {
    engine: Engine.WebKit,
    tabs: [PHONE, PHONE],
    steps: [step(Act.PUBLISH, 1, 80), step(Act.SUSPEND, 0, 12_000), step(Act.SHOW, 0, REST_MS)],
  },
  // The tab is hidden and seen again, twice.
  "every-second-return-costs-the-runtime": {
    engine: Engine.WebKit,
    tabs: [PHONE],
    steps: [
      step(Act.WRITE, 0, REST_MS),
      step(Act.HIDE, 0, 1500),
      step(Act.SHOW, 0, 1500),
      step(Act.HIDE, 0, 1500),
      step(Act.SHOW, 0, REST_MS),
    ],
  },
  // The second tab's disk Worker gets the volume, and its page is busy for seven seconds just then. So nothing is written.
  "gives-up-too-soon-on-its-volume": phone(
    step(Act.HIDE, 0, 50),
    step(Act.STALL, 1, 100, 1),
    step(Act.SHOW, 0, REST_MS),
  ),
  "does-not-watch-the-sites-data": {
    engine: Engine.Chromium,
    tabs: [DESKTOP],
    steps: [step(Act.PUBLISH, 0, REST_MS), step(Act.CLEAR, 0, REST_MS)],
  },
  "ends-a-start-with-the-browsers-error": repairedCases["a clear while a tab opens its volume"]!,
  // The first tab's disk Worker has asked whether its folder is still the site's when the site is cleared. It hears late that it is, because
  // both folders are from before the clear. The second tab has only asked for the new folder by then. If the old Worker lists its own now,
  // the browser refuses the site's files to everybody.
  "lists-the-folder-without-one-more-look": {
    engine: Engine.Chromium,
    tabs: [DESKTOP],
    steps: [step(Act.PUBLISH, 0, 24), step(Act.OPEN, 0, 0, 1), step(Act.CLEAR, 0, REST_MS)],
  },
  // The clear comes while the second tab waits and the first one opens its file.
  "tries-on-after-a-clear": {
    engine: Engine.WebKit,
    tabs: [DESKTOP, DESKTOP],
    steps: [step(Act.PUBLISH, 0, 35), step(Act.CLEAR, 0, 2 * REST_MS)],
  },
  "begins-to-watch-without-a-look":
    repairedCases["a clear before the runtime of a tab has looked at the site's databases"]!,
  "asks-for-a-lock-before-the-folder":
    repairedCases["a clear while a tab looks for the site's folder, and a new visitor"]!,
  "closed-page-does-not-wait-for-its-save": {
    engine: Engine.Chromium,
    tabs: [DESKTOP],
    steps: [step(Act.PUBLISH, 0, REST_MS), step(Act.WRITE, 0), step(Act.CLOSE, 0, 1500)],
  },
  "parked-tab-always-reports-a-loss": phone(step(Act.HIDE, 0, 1500), step(Act.LEAVE, 0, REST_MS)),
  "old-follower-believes-a-newer-leader":
    repairedCases["a tab from before a clear that hears a leader from after it"]!,
  "closes-the-file-of-a-tab-that-is-seen-again":
    repairedCases["a tab that is hidden and seen again during its last save"]!,
  "hidden-tab-waits-on-for-its-volume":
    repairedCases["a tab that is hidden again and stopped before it has its volume back"]!,
  "hidden-tab-goes-on-opening-its-file":
    repairedCases["a tab that is hidden again and stopped with the lock and without its file"]!,
  "leaves-the-volume-with-a-worker-without-a-page":
    repairedCases[
      "two new tabs after a clear that both start a disk Worker behind one that never ends"
    ]!,
  "takes-the-volume-from-whoever-came-first":
    repairedCases[
      "two new tabs after a clear that both start a disk Worker behind one that never ends"
    ]!,
  "takes-the-volume-of-a-worker-that-still-saves":
    repairedCases["a new tab beside a page that WebKit has suspended during a save"]!,
  "gives-each-volume-the-same-file-name":
    repairedCases[
      "a new visitor after a clear beside a page that WebKit has suspended during a save"
    ]!,
  "asks-for-the-owner-although-the-site-has-its-file":
    repairedCases["a new tab in line behind a stopped one, beside a page that is kept"]!,
  "reports-a-loss-that-is-none":
    repairedCases["a tab that is refused its volume and leaves just then"]!,
}
