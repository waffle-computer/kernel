import {
  catchAllOutcomes,
  runSwallowingGuest,
  swallowingGuests,
} from "./fixtures/guest-exit-run.js"

/** @browserEntry Runs guest-exit-trap.test.ts's guests in real browser Workers, and logs each step. */
export async function runGuestExitBrowser() {
  const guests = []
  const report = (line: string) => console.log(line)
  for (const guest of swallowingGuests) {
    const { exit, ranOn, stderr, errors } = await runSwallowingGuest(guest, false, { report })
    const passed =
      exit.kind === guest.exit.kind &&
      exit.code === guest.exit.code &&
      !ranOn &&
      stderr === "" &&
      errors.length === 0
    guests.push({ name: guest.name, passed, exit, ranOn, stderr, errors })
  }
  return { catchAll: catchAllOutcomes(), guests }
}
