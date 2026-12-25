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
    // Beside a page that comes back during its last save: this one has given its volume away long ago.
    name: "leads-before-it-has-its-volume-back",
    file: PARKING,
    find: `    while (isComingBack(w) && !isGone())
      await changeOrLook(w, Head.FILE_STATE, fileState(w), LOOK_MS)
    if (this.isAway || this.isEnding || fileState(w) !== FileState.OPEN) return
`,
    replace: "    if (this.isAway || this.isEnding || isGone()) return\n",
    caughtBy: Rule.LEADS_WITH_VOLUME,
  },
  {
    // Beside a page whose runtime has begun during a clear: this one has begun before it.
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
    // Beside one that has heard an old word.
    name: "follower-keeps-its-first-leader",
    file: PRESENCE,
    find: "    if (this.current.role === Role.Follower) return this.follow(here)\n",
    replace: "    if (this.current.role === Role.Follower) return\n",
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
    // Beside a tab that waits for a file that an older tab has.
    name: "waits-for-a-taken-file-without-end",
    file: DISK_OPEN,
    find: "        if (performance.now() >= end)\n",
    replace: "        if (end < 0)\n",
    caughtBy: Rule.SETTLES,
  },
  {
    // With its file open, and not in the last save. The rest would be excused.
    name: "parks-with-the-volume",
    file: PARKING,
    find: "    this.isAway = true\n    letGo(this.w)\n",
    replace: "    this.isAway = true\n",
    caughtBy: Rule.STOPS_WITHOUT,
  },
  {
    // Beside a tab that is left while its runtime starts.
    name: "left-page-keeps-the-volume",
    file: PARKING,
    find: "    leaveVolume(this.w, this.view.lastSaveMs)\n",
    replace: "    if (this.isOver) leaveVolume(this.w, this.view.lastSaveMs)\n",
    caughtBy: Rule.STOPS_WITHOUT,
  },
  {
    // Beside a disk Worker that waits to have its volume again.
    name: "stopped-follower-gets-the-volume",
    file: PRESENCE,
    find: "    this.place?.abort()\n",
    replace: "",
    caughtBy: Rule.STOPS_WITHOUT,
  },
  {
    // Beside a tab that finds the lock taken by its own disk Worker. This word is from a tab with other locks.
    name: "believes-an-old-word-of-its-leader",
    file: PRESENCE,
    find: "    if (!this.isSeeking || !(await this.isTaken())) return\n",
    replace: "    if (!this.isSeeking) return\n",
    caughtBy: Rule.TELLS_WHY,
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
    // Beside what is excused of a clear that comes while the volume is opened.
    name: "does-not-say-that-a-clear-needs-a-new-page",
    file: PRESENCE,
    find: "    ? new VfsError(VfsErrorCode.OwnerLost, OPFS_VFS, CLEARED)\n",
    replace: "    ? new VfsError(VfsErrorCode.OwnerLost, OPFS_VFS, message)\n",
    caughtBy: Rule.TELLS_WHY,
  },
  {
    // Beside the same advice to a tab that was opening its volume.
    name: "says-to-restart-the-browser-after-a-clear",
    file: PRESENCE,
    find: "    ? new VfsError(VfsErrorCode.OwnerLost, OPFS_VFS, CLEARED)\n",
    replace: '    ? new VfsError(VfsErrorCode.OwnerLost, OPFS_VFS, "Restart the browser")\n',
    caughtBy: Rule.TELLS_WHY,
  },
  {
    // Beside a wait for a disk Worker that the page itself has ended: this one is gone.
    name: "waits-on-after-its-disk-worker-is-gone",
    file: pageFile("stuck-volume.ts"),
    find: "    late.abort()\n",
    replace: "    late.abort()\n    await new Promise((resolve) => setTimeout(resolve, 5000))\n",
    caughtBy: Rule.LEADS_WITH_VOLUME,
  },
  {
    // Beside a page that doesn't hear of a clear: its next save has to.
    name: "saves-without-asking-for-the-file",
    file: DISK_LOOP,
    find: "    if (!(await file.isCurrent()) && !file.isLost)\n",
    replace: "    if (file.isLost && !(await file.isCurrent()))\n",
    caughtBy: Rule.OLD_ENDS,
  },
  {
    name: "ends-without-its-last-save",
    file: pageFile("own-disk.ts"),
    find: "    letGo(w)\n    await this.whileIn(w, isOpen, limitMs)\n    const isSavedNow = isAllSaved(store)\n",
    replace: "    const isSavedNow = true\n",
    caughtBy: Rule.SAVES_ALL,
  },
  {
    // Beside a wait for a dead disk Worker: this one lives, and has given its volume back.
    name: "waits-although-all-is-saved",
    file: pageFile("own-disk.ts"),
    find: "    await this.whileIn(w, isOpen, limitMs)\n",
    replace: "    await this.whileIn(w, () => true, limitMs)\n",
    caughtBy: Rule.LEADS_WITH_VOLUME,
  },
  {
    // Beside changes that are lost with a parked tab: that one has to say so.
    name: "loses-changes-without-a-word",
    file: pageFile("own-disk.ts"),
    find: "return wasSaved && !hasUnsaved(store)\n",
    replace: "return wasSaved || !hasUnsaved(store)\n",
    caughtBy: Rule.SAVES_ALL,
  },
  {
    // Beside a tab that leaves without the volume, and with everything saved.
    name: "reports-a-loss-at-every-end",
    file: pageFile("own-disk.ts"),
    find: "    this.hasLetGo = isAway(store.w)\n    return isKept\n",
    replace: "    this.hasLetGo = isAway(store.w)\n    return false\n",
    caughtBy: Rule.SAVES_ALL,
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
