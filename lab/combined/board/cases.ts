/** Cases of our own beside the scoreboard's, for every system it measures. Import this before the scoreboard's page. */
import { CASES, type CaseId, type CaseSpec, GUEST_SCRIPT } from "../../home/scoreboard/board/lib/cases.ts"

export const Extra = { COPY_SYNC: "copysync", CREATE_SYNC: "createsync", SHORT_LOOPS: "loop4short", BESIDE: "beside" } as const
const TIMEOUT_MS = 120_000
const spec = (id: string, label: string, forks: number): CaseSpec => ({ id: id as CaseId, label, divisor: 1, unit: "once", forks, timeoutMs: TIMEOUT_MS })

const known = CASES as CaseSpec[]
if (!known.some(({ id }) => (id as string) === Extra.COPY_SYNC)) {
  known.push(spec(Extra.COPY_SYNC, "copy 200 files, then `sync`", 3), spec(Extra.CREATE_SYNC, "write 20 files, then `sync`", 3), spec(Extra.SHORT_LOOPS, "four short loops side by side", 5), { ...spec(Extra.BESIDE, "the first `clear` beside a program that computes", 3), once: true })
}

const SCRIPT = String.raw`copysync) rm -rf t; sync; s; cp -r tree t && sync; e; cat t/d*/f*.txt >o; sha256sum o >o1; read a z <o1; r $a;;
createsync) rm -rf n; mkdir n; sync; s; for f in 0 1 2 3 4 5 6 7 8 9; do echo $f >n/$f; echo $f >n/x$f; done; sync; e; cat n/? >o; count -l o; r $q;;
loop4short) s; for j in 1 2 3 4; do (i=0; while [ $i -lt 5000 ]; do i=$((i+1)); done; echo $i >p$j) & done; wait; e; cat p1 p2 p3 p4 >o; sort -u o >o1; read a <o1; count -l o; r $a $q;;
beside) need clear; clear >o; (while :; do :; done) & s; clear >o; e; kill $!; wait; [ -s o ] && r printed;;
`
const LAST = "*) na unknown case;;"
export const EXTENDED_SCRIPT = GUEST_SCRIPT.replace(LAST, `${SCRIPT}${LAST}`)
/** What each extra case must print, given what copying the tree prints. */
export const extraResults = (copied: string): Record<string, string> => ({ [Extra.COPY_SYNC]: copied, [Extra.CREATE_SYNC]: "10", [Extra.SHORT_LOOPS]: "5000 4", [Extra.BESIDE]: "printed" })
