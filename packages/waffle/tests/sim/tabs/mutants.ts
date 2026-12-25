import type { SuiteMutant } from "../engine.ts"
import { TabsRule as Rule } from "./names.ts"
import { pageFile, storeFile } from "./sources.ts"

const PRESENCE = pageFile("api/tabs/presence.ts")
const TURN = pageFile("api/tabs/turn.ts")
const PARKING = pageFile("api/life/parking.ts")
const DISK_LOOP = storeFile("disk-loop.ts")
const DISK_OPEN = pageFile("disk-open.ts")

/** One for each rule and for each exception from one. */
export const mutants: readonly SuiteMutant[] = [
  {
    name: "comes-back-without-the-lock",
    file: DISK_LOOP,
    find: "    const isBack = takeLock()\n",
    replace: "    const isBack = Promise.resolve()\n",
    caughtBy: Rule.ONE_WRITER,
  },
  {
    name: "comes-back-although-somebody-has-written",
    file: DISK_LOOP,
    find: "    if (!disk.isStillMine())\n",
    replace: "    if (disk === undefined)\n",
    caughtBy: Rule.ONE_WRITER,
  },
  {
    name: "leads-while-parked",
    file: PRESENCE,
    find: "    if (hadLease && this.turn === turn) this.isParked()\n",
    replace: "",
    caughtBy: Rule.LEADS_WITH_VOLUME,
  },
  {
    // `Known.TWO_LEAD` lasts for about a second, and this one for good.
    name: "leads-after-another-tab-went-on",
    file: PRESENCE,
    find: "    if (loss.reason !== OwnerLossReason.Superseded) return void this.end(errorOf(loss))\n",
    replace: `    if (loss.reason !== OwnerLossReason.Superseded) return void this.end(errorOf(loss))
    if (this.turn?.lease) return
`,
    caughtBy: Rule.LEADS_WITH_VOLUME,
  },
  {
    name: "leads-after-a-clear",
    file: PRESENCE,
    find: "    if (loss.reason !== OwnerLossReason.Superseded) return void this.end(errorOf(loss))\n",
    replace: "    if (loss.reason !== OwnerLossReason.Superseded) return\n",
    caughtBy: Rule.OLD_ENDS,
  },
  {
    name: "seen-follower-stays-out-of-the-line",
    file: PRESENCE,
    find: "    if (role === Role.Follower) this.standInLine()\n",
    replace: "",
    caughtBy: Rule.SETTLES,
  },
  {
    name: "seen-page-does-not-ask-again",
    file: PRESENCE,
    find: "    if (role === Role.Joining && !this.question) this.join()\n",
    replace: "",
    caughtBy: Rule.SETTLES,
  },
  {
    name: "says-nothing-of-a-silent-leader",
    file: TURN,
    find: "    this.patience = setTimeout(onSilence, ms)\n",
    replace: "",
    caughtBy: Rule.SAYS_SILENT,
  },
  {
    name: "leader-does-not-say-that-it-is-ready",
    file: PRESENCE,
    find: "    if (this.current.role !== Role.Starting) return this.sayHere()\n",
    replace: "    if (this.current.role !== Role.Starting) return\n",
    caughtBy: Rule.KNOWS_READY,
  },
  {
    name: "published-state-stays-with-the-leader",
    file: pageFile("api/tabs/lease.ts"),
    find: "state: structuredClone(state) }\n    this.onNews()\n",
    replace: "state: structuredClone(state) }\n",
    caughtBy: Rule.SEES_PUBLISHED,
  },
  {
    name: "starts-while-hidden",
    file: PRESENCE,
    find: "    if (this.isSeen) this.start()\n",
    replace: "    this.start()\n",
    caughtBy: Rule.STARTS_SEEN,
  },
  {
    name: "hidden-follower-stays-in-line",
    file: PRESENCE,
    find: "    this.leaveLine()\n    if (this.turn && ",
    replace: "    if (this.turn && ",
    caughtBy: Rule.HIDDEN_LEAVES_LINE,
  },
  {
    // One that comes back may wait for a second, but not for as long as it takes.
    name: "waits-for-its-volume-without-end",
    file: DISK_OPEN,
    find: "      { onBusy: Busy.Error, reloadGraceMs: RETURN_MS },\n",
    replace: "      { onBusy: Busy.Wait, reloadGraceMs: RETURN_MS },\n",
    caughtBy: Rule.HIDDEN_LEAVES_LINE,
  },
  {
    // Neither in the last save nor in line, which would be excused.
    name: "parks-with-the-volume",
    file: PARKING,
    find: "    this.isAway = true\n    letGo(this.w)\n",
    replace: "    this.isAway = true\n",
    caughtBy: Rule.STOPS_WITHOUT,
  },
  {
    name: "lease-ends-for-another-reason",
    file: PRESENCE,
    find: "    turn.park(PARKED)\n",
    replace: "    turn.park(LEFT)\n",
    caughtBy: Rule.TELLS_WHY,
  },
  {
    name: "ends-without-its-error",
    file: PRESENCE,
    find: "    if (loss.reason !== OwnerLossReason.Superseded) return void this.end(errorOf(loss))\n",
    replace: "    if (loss.reason !== OwnerLossReason.Superseded) return void this.end()\n",
    caughtBy: Rule.TELLS_WHY,
  },
  {
    name: "listens-after-it-has-left",
    file: PRESENCE,
    find: "    for (const stop of this.stopListening) stop()\n",
    replace: "",
    caughtBy: Rule.LEAVES_CLEAN,
  },
  {
    name: "leaves-its-channel-open",
    file: PRESENCE,
    find: "    this.channel.close()\n",
    replace: "",
    caughtBy: Rule.LEAVES_CLEAN,
  },
]
