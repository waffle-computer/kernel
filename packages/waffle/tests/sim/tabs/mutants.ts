import type { SuiteMutant } from "../engine.ts"
import { TabsRule as Rule } from "./names.ts"
import { pageFile, storeFile } from "./sources.ts"

const PRESENCE = pageFile("api/tabs/presence.ts")
const TURN = pageFile("api/tabs/turn.ts")
const PARKING = pageFile("api/life/parking.ts")
const DISK_LOOP = storeFile("disk-loop.ts")
const DISK_OPEN = pageFile("disk-open.ts")
const OWN_DISK = pageFile("own-disk.ts")

/** One for each rule and for each exception from one. */
export const mutants: readonly SuiteMutant[] = [
  {
    name: "comes-back-without-the-lock",
    file: DISK_LOOP,
    find: "    await takeLock(signal)\n",
    replace: "    void takeLock\n",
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
    // Beside a tab that a busy follower costs its runtime.
    name: "every-second-return-costs-the-runtime",
    file: DISK_LOOP,
    find: "    if (!disk.isStillMine())\n",
    replace: "    if (!disk.isStillMine() || Atomics.load(w, Head.CHANGES) % 2 === 0)\n",
    caughtBy: Rule.KEEPS_RUNTIME,
  },
  {
    // Beside the same: here the follower has time again before the tab may give up.
    name: "gives-up-too-soon-on-its-volume",
    file: DISK_OPEN,
    find: "const RETURN_MS = 1000\n",
    replace: "const RETURN_MS = 350\n",
    caughtBy: Rule.KEEPS_RUNTIME,
  },
  {
    name: "leads-while-parked",
    file: PRESENCE,
    find: "    if (hadLease && this.turn === turn) this.isParked()\n",
    replace: "",
    caughtBy: Rule.LEADS_WITH_VOLUME,
  },
  {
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
    name: "follower-keeps-its-first-leader",
    file: PRESENCE,
    find: "    if (!isTrue || !(this.isSeeking || this.current.role === Role.Follower)) return\n",
    replace: "    if (!isTrue || !(this.isSeeking || this.isFollowing(leaderId))) return\n",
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
    caughtBy: Rule.SAYS_SILENT,
  },
  {
    name: "hidden-tab-waits-on-for-its-volume",
    file: DISK_LOOP,
    find: "      if (this.isGivenUp) return undefined\n",
    replace: "",
    caughtBy: Rule.STOPS_WITHOUT,
  },
  {
    name: "hidden-tab-goes-on-opening-its-file",
    file: DISK_LOOP,
    find: "      if (!this.isGivenUp) return await file.reopen(signal)\n",
    replace: "      if (!this.isGivenUp) return await file.reopen()\n",
    caughtBy: Rule.STOPS_WITHOUT,
  },
  {
    name: "closes-the-file-of-a-tab-that-is-seen-again",
    file: storeFile("disk-hold.ts"),
    find: "  Atomics.load(w, Head.DISK_HOLD) === DiskHold.HEARD\n",
    replace: "  w !== undefined\n",
    caughtBy: Rule.LEADS_WITH_VOLUME,
  },
  {
    name: "starts-on-in-a-page-that-is-left",
    file: PARKING,
    find: "    if (!this.w) return this.giveUp()\n    this.isAway = true\n    leaveVolume",
    replace: "    if (!this.w) return\n    this.isAway = true\n    leaveVolume",
    caughtBy: Rule.STOPS_WITHOUT,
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
    // Not in the last save, which would be excused.
    name: "parks-with-the-volume",
    file: PARKING,
    find: "    this.isAway = true\n    letGo(this.w)\n",
    replace: "    this.isAway = true\n",
    caughtBy: Rule.STOPS_WITHOUT,
  },
  {
    name: "left-page-keeps-the-volume",
    file: PARKING,
    find: "    leaveVolume(this.w, this.view.lastSaveMs)\n",
    replace: "    if (this.isOver) leaveVolume(this.w, this.view.lastSaveMs)\n",
    caughtBy: Rule.STOPS_WITHOUT,
  },
  {
    name: "stopped-follower-gets-the-volume",
    file: PRESENCE,
    find: "    this.place?.abort()\n",
    replace: "",
    caughtBy: Rule.STOPS_WITHOUT,
  },
  {
    name: "believes-an-old-word-of-its-leader",
    file: PRESENCE,
    find: "|| (await this.asked(around.lock.isWith(life)))\n",
    replace: "|| this.isSeeking\n",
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
    // Beside a file that a tab from before a clear can't open, because a newer one has it: here nothing was cleared.
    name: "parks-with-its-file-open",
    file: DISK_LOOP,
    find: "    file.close()\n    await giveLockBack()\n",
    replace: "    await giveLockBack()\n",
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
    file: OWN_DISK,
    find: "    letGo(w)\n    await this.whileIn(w, isOpen, limitMs)\n    const isSavedNow = isAllSaved(store)\n",
    replace: "    const isSavedNow = true\n",
    caughtBy: Rule.SAVES_ALL,
  },
  {
    // Beside a wait for a dead disk Worker: this one lives, and has given its volume back.
    name: "waits-although-all-is-saved",
    file: OWN_DISK,
    find: "    await this.whileIn(w, isOpen, limitMs)\n",
    replace: "    await this.whileIn(w, () => true, limitMs)\n",
    caughtBy: Rule.LEADS_WITH_VOLUME,
  },
  {
    // Beside changes that are lost with a parked tab: that one has to say so.
    name: "loses-changes-without-a-word",
    file: OWN_DISK,
    find: "return wasSaved && !hasUnsaved(store)\n",
    replace: "return wasSaved || !hasUnsaved(store)\n",
    caughtBy: Rule.SAVES_ALL,
  },
  {
    // Beside a tab that leaves without the volume, and with everything saved.
    name: "reports-a-loss-at-every-end",
    file: OWN_DISK,
    find: "    const isKept = await this.saveLast(store, limitMs)\n",
    replace: "    await this.saveLast(store, limitMs)\n    const isKept = false\n",
    caughtBy: Rule.SAVES_ALL,
  },
  {
    name: "reports-a-loss-that-is-none",
    file: OWN_DISK,
    find: "  if (fileState(store.w) === FileState.CHANGED) return !hasUnsaved(store)\n",
    replace: "",
    caughtBy: Rule.SAVES_ALL,
  },
  {
    // Beside a tab from before a clear that has the new file: this one has waited in line, and could have noticed.
    name: "opens-its-volume-without-a-second-look-at-the-folder",
    file: storeFile("disk-file.ts"),
    find: "  if (!(await isSameRoot(storage, root))) throw new SiteCleared()\n",
    replace: "",
    caughtBy: Rule.TELLS_WHY,
  },
  {
    name: "looks-for-the-folder-only-with-the-lock",
    file: DISK_OPEN,
    find: `  const root = await rootOf(storage)
  const giveBack = await takeVolume(lock, patience, tellStage)
`,
    replace: `  const giveBack = await takeVolume(lock, patience, tellStage)
  const root = await rootOf(storage)
`,
    caughtBy: Rule.ONE_WRITER,
  },
  {
    // Beside a new tab that can't open the file of an older one. These two are both from before the clear, and share their locks.
    name: "old-follower-believes-a-newer-leader",
    file: PRESENCE,
    find: "|| (await this.asked(around.lock.isWith(life)))\n",
    replace: "|| this.current.role === Role.Follower\n",
    caughtBy: Rule.SETTLES,
  },
  {
    // Beside a page that doesn't hear of a clear: this one has been open for long.
    name: "does-not-watch-the-sites-data",
    file: storeFile("disk-watch.ts"),
    find: "    if (signal.aborted) end()\n",
    replace: "    if (!signal.aborted) end()\n",
    caughtBy: Rule.OLD_ENDS,
  },
  {
    // Beside a page that has waited for its last save as long as it may.
    name: "closed-page-does-not-wait-for-its-save",
    file: PARKING,
    find: "    leaveVolume(this.w, this.view.lastSaveMs)\n",
    replace: "    leaveVolume(this.w, 0)\n",
    caughtBy: Rule.SAVES_ALL,
  },
  {
    name: "parked-tab-always-reports-a-loss",
    file: OWN_DISK,
    find: "return wasSaved && !hasUnsaved(store)\n",
    replace: "return false\n",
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
