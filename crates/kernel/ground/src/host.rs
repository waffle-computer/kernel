//! The few things that only JavaScript can do. None of them is called while this Worker has the lock.
use crate::abi::times::Moment;
use crate::ids::Slot;
use crate::lock::Outside;

// SAFETY: these are functions that take and give only numbers, as the page declares them. A module gets no others under
// these names.
#[link(wasm_import_module = "host")]
unsafe extern "C" {
    #[link_name = "now"]
    safe fn host_now() -> f64;
    #[link_name = "moment"]
    safe fn host_moment() -> Moment;
    #[link_name = "of_wall"]
    safe fn host_of_wall(moment: f64) -> Moment;
    #[link_name = "woken"]
    safe fn host_woken(slot: u32);
    #[link_name = "ring"]
    safe fn host_ring();
    #[link_name = "notes"]
    safe fn host_notes();
    #[link_name = "spend"]
    safe fn host_spend(calls: u32);
}
/// Milliseconds since the epoch, for the times of files.
#[inline(always)]
pub fn now(_: &Outside) -> f64 {
    host_now()
}
/// The same for every other time in the tables.
#[inline(always)]
pub fn moment(_: &Outside) -> Moment {
    host_moment()
}
/// The moment in the tables at which `CLOCK_REALTIME` will say `ms`, as long as nobody sets that clock.
#[inline(always)]
pub fn of_wall(_: &Outside, ms: f64) -> Moment {
    host_of_wall(ms)
}
/// A process of this Worker may go on. Its stack is a promise of this Worker.
pub(crate) fn woken(slot: Slot) {
    host_woken(slot.index());
}
/// The Worker for programs without the tables sleeps on a bell in another memory, because those programs ring it too.
pub(crate) fn ring() {
    host_ring();
}
/// The page has left something to do.
#[inline(never)]
pub(crate) fn notes() {
    host_notes();
}
/// The program that calls has used up so many more of the calls that it may make before the next look at the clock.
#[inline(never)]
pub fn spend(_: &Outside, calls: u32) {
    host_spend(calls);
}
