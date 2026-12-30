//! What every call of the kernel stands on. The tables are in one memory that all Workers share, and TypeScript works on the
//! same ones. A module built on this has no stack in memory and no data of its own: any number of instances and any number of
//! modules can work side by side, and one that is ended leaves nothing behind but what its lock and its undo list say.
//!
//! Three rules keep it so, and the build looks at each:
//! - A value of more than one register only goes through functions that are inlined. The others return one register: an enum
//!   whose variants fit into it, or a [`Packed`](packed::Packed) result.
//! - No `static`, no literal text outside [`say!`], and no `panic!`, whose message would be data. [`trap`] ends a call instead.
//! - Who takes the lock gives it back, on every path, see [`lock::with`].
//!
//! Only this crate touches the memory. What it gives to others is safe for every input: an id leads to a row that exists, a
//! row has its fields, and a piece of bytes knows its end.
#![no_std]
#![feature(asm_experimental_arch, core_intrinsics, stdarch_wasm_atomic_wait)]
// For loads and stores of bytes that need no alignment and are volatile. Only `bytes` uses them.
#![allow(internal_features)]

mod at;
pub mod bytes;
pub mod change;
pub mod edit;
pub mod free;
pub mod held_pages;
pub mod host;
pub mod ids;
pub mod lock;
pub mod packed;
mod rows;
pub mod tables;
pub mod text;
pub mod undo;
pub mod word;

pub use layout::Place;
pub use rows::Cut;
pub use waffle_kernel_abi as abi;
pub use waffle_kernel_abi::layout;

/// The tables contradict each other here. That ends the system, and the page names the first place that was noted. `row` is 0 when it
/// is no row's fault. The note is not part of the change, so taking the change back leaves it.
#[cold]
#[inline(never)]
pub fn broken(place: Place, row: u32) -> ! {
    use layout::broken::{NONE, PLACE_BITS};
    tables::global::broken().exchange(NONE, (row << PLACE_BITS) | place as u32);
    trap()
}

/// Ends the call in the middle, for what cannot happen. The next call of this Worker takes its change back.
#[cold]
#[inline(never)]
pub fn trap() -> ! {
    core::arch::wasm32::unreachable()
}
