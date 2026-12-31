//! The few things that only JavaScript can do. None of them is called while this Worker has the lock.
use crate::abi::Numbered;
use crate::abi::layout::{Errno, Wants};
use crate::abi::times::Moment;
use crate::bytes::Bytes;
use crate::ids::{InodeId, ProgramId, Slot};
use crate::lock::Outside;
use crate::tables::area::Wanted;
use crate::word::Named;

// SAFETY: these are functions that take and give only numbers, as the page declares them. A module gets no others under
// these names.
#[link(wasm_import_module = "host")]
unsafe extern "C" {
    #[link_name = "bad_caller"]
    safe fn host_bad_caller(caller: u32);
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
    #[link_name = "measure"]
    safe fn host_measure(slot: u32);
    #[link_name = "ask"]
    safe fn host_ask(slot: u32, row: i32, file: i32, hash: u32, text: u32, length: u32) -> bool;
    #[link_name = "ask_contents"]
    safe fn host_ask_contents(slot: u32, row: i32, file: i32, hash: u32, source: u32) -> bool;
    #[link_name = "program_of"]
    safe fn host_program_of(source: u32) -> i32;
    #[link_name = "show"]
    safe fn host_show(program: i32, from: f64, bytes: u32) -> f64;
    #[link_name = "fill_source"]
    safe fn host_fill_source(program: i32, source: u32) -> f64;
    #[link_name = "pour"]
    safe fn host_pour(program: i32, from: f64, bytes: u32);
    #[link_name = "asked_over"]
    safe fn host_asked_over(slot: u32);
    #[link_name = "spend"]
    safe fn host_spend(calls: u32);
    #[link_name = "closed"]
    safe fn host_closed(ticket: i32) -> i32;
    #[link_name = "random"]
    safe fn host_random(bytes: u32);
}
/// The host throws a RangeError before the call touches the tables. Even a returning import cannot continue the call.
#[cold]
#[inline(never)]
pub fn bad_caller(caller: u32) -> ! {
    host_bad_caller(caller);
    crate::trap()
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
/// Notes in the tables how long a thread of this Worker has run until now, and how large its memory is. Others are behind by
/// the time since they last waited, or since their turn began.
#[inline(always)]
pub fn measure(_: &Outside, slot: Slot) {
    host_measure(slot.index());
}
/// Asks the page for the name or the contents that `wanted` says, unless it has been asked already. Whether the thread has to wait
/// for the answer.
#[inline(always)]
pub fn ask(_: &Outside, slot: Slot, wanted: &Wanted) -> bool {
    let row = wanted.of().get().map_or(0, InodeId::word);
    let (slot, file, hash) = (slot.index(), wanted.file().get(), wanted.hash().get());
    if wanted.what().get() == Some(Wants::Name) {
        let (text, length) = (wanted.text().get(), wanted.length().get());
        host_ask(slot, row, file, hash, text, length)
    } else {
        host_ask_contents(slot, row, file, hash, wanted.source().place())
    }
}
/// The program of the system image that has the contents for which these bytes stand.
#[inline(always)]
pub fn program_of(_: &Outside, source: &Bytes) -> Option<ProgramId> {
    ProgramId::from_word(host_program_of(source.place()))
}
/// Copies up to so many bytes of a program of the system image onto the stage of this Worker, from `from` on. Answers how many the whole
/// program has.
#[inline(always)]
pub fn show(_: &Outside, program: ProgramId, from: f64, bytes: u32) -> f64 {
    host_show(program.word(), from, bytes)
}
/// What stands for the contents and how many bytes there are, even when no pages will be taken.
#[inline(always)]
pub fn fill_source(_: &Outside, program: Option<ProgramId>, source: &Bytes) -> f64 {
    host_fill_source(program.map_or(0, ProgramId::word), source.place())
}
/// Copies bytes of the image or the contents brought by the page into the pages this Worker has taken.
#[inline(always)]
pub fn pour(_: &Outside, program: Option<ProgramId>, from: f64, bytes: u32) {
    host_pour(program.map_or(0, ProgramId::word), from, bytes);
}
/// The thread has its answer, or no longer wants one.
#[inline(always)]
pub fn asked_over(_: &Outside, slot: Slot) {
    host_asked_over(slot.index());
}
/// A process of this Worker may go on. Its stack is a promise of this Worker.
pub(crate) fn woken(slot: Slot) {
    host_woken(slot.index());
}
/// The Worker for programs without the tables sleeps on a bell in another memory, because those programs ring it too.
pub(crate) fn ring() {
    host_ring();
}
/// Nobody has the file in a folder of the computer any more that the host knows by this ticket. To hear so twice does no harm. Answers
/// what is wrong when the computer has lost something of the file.
pub(crate) fn closed(ticket: i32) -> Option<Errno> {
    match host_closed(ticket) {
        0 => None,
        errno => Some(Errno::from_number(errno.wrapping_neg()).unwrap_or(Errno::EIO)),
    }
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
/// Puts so many random bytes on the stage of this Worker, which has room for them.
#[inline(always)]
pub fn random(_: &Outside, bytes: u32) {
    host_random(bytes);
}
