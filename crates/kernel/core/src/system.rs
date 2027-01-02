//! `sysinfo`: how long the machine runs, how busy it is, and what it has.
use crate::calls::begin;
use crate::clock;
use crate::proc::count_load;
use crate::signals::rows_in_use;
use abi::layout::ProcessState;
use abi::{Answer, Refusal};
use ground::host;
use ground::ids::Slot;
use ground::lock::{self, Quiet};
use ground::tables::global;
use ground::tables::store::PAGE_BYTES;

/// Linux's `struct sysinfo` for 32 bits, in bytes. What nobody knows here stays 0.
mod record {
    pub const UP_TIME: u32 = 0;
    pub const LOADS: [u32; 3] = [4, 8, 12];
    pub const ALL_MEMORY: u32 = 16;
    pub const FREE_MEMORY: u32 = 20;
    pub const TASKS: u32 = 40;
    pub const UNIT: u32 = 52;
    pub const BYTES: u32 = 64;
}
/// What `sysinfo` and `/proc/meminfo` call the machine's memory, in pages of 4 KiB: all that a memory of 32 bits can have.
/// Nothing is ever taken from it, because nobody knows how much the browser has left.
pub const MEMORY_PAGES: u32 = 1 << 20;

/// `struct sysinfo` is on the stage then.
#[unsafe(no_mangle)]
pub extern "C" fn sysinfo(caller: u32) -> Answer {
    /// So many more bits are behind the point here than in the tables.
    const MORE_BITS: u32 = 5;
    const MS_PER_SECOND: f64 = 1000.0;
    let (me, mut outside) = begin(caller);
    host::measure(&outside, me.slot);
    let now = clock::told(&outside);
    let out = me.area().stage().part(0, record::BYTES);
    lock::with(&mut outside, me.worker, |locked| {
        let up = count_load(locked, now.0);
        out.clear();
        out.put_word(record::UP_TIME, whole_from(up / MS_PER_SECOND));
        let loads = [
            global::load_one(),
            global::load_five(),
            global::load_fifteen(),
        ];
        for (at, load) in record::LOADS.into_iter().zip(loads) {
            out.put_word(at, load.get() << MORE_BITS);
        }
        out.put_word(record::ALL_MEMORY, MEMORY_PAGES);
        out.put_word(record::FREE_MEMORY, MEMORY_PAGES);
        // Half a word, and what is behind it is 0 for as many processes as there can be.
        out.put_word(record::TASKS, tasks(locked.quiet()));
        out.put_word(record::UNIT, PAGE_BYTES);
        Ok::<_, Refusal>(())
    })
    .into()
}
/// Threads count too, and whoever has ended until somebody has asked how.
#[inline(always)]
fn tasks(quiet: Quiet) -> u32 {
    rows_in_use(quiet)
        .filter(|slot: &Slot| !slot.row().state().is(ProcessState::Free))
        .count() as u32
}
/// The next whole number, unless it is one.
#[inline(always)]
fn whole_from(number: f64) -> u32 {
    let cut = number as u32;
    cut + (f64::from(cut) < number) as u32
}
