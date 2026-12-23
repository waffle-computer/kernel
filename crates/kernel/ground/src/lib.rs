//! What every call of the kernel stands on. The tables are in one memory that all Workers share, and TypeScript works on the
//! same ones. A module built on this has no stack in memory and no data of its own: any number of instances and any number of
//! modules can work side by side, and one that is ended leaves nothing behind but what its lock and its undo list say.
//!
//! Three rules keep it so, and the build looks at each:
//! - A value of more than one register only goes through functions that are inlined. Everything else gets the address of its
//!   place in the Worker's [`area`], or several values packed into one.
//! - No `static`, and no literal text outside [`text::literal`].
//! - Who takes the lock gives it back, on every path, see [`lock::Held`].
#![no_std]
#![feature(asm_experimental_arch, stdarch_wasm_atomic_wait)]

pub mod area;
pub mod at;
pub mod change;
pub mod host;

pub mod lock;
pub mod rows;
pub mod table;
pub mod text;
pub mod undo;

pub use waffle_kernel_abi as abi;
pub use waffle_kernel_abi::layout;
