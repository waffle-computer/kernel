//! Where the rows of the tables are. A number may come from a word that somebody else is changing, so each is cut to the size of
//! its table: a wrong one leads to a wrong row, and never out of the tables.
use crate::at;
use crate::layout::{dentry, file, handle, inode, kernel, pipe, proc, terminal, worker};
use crate::table::*;

const WORD: u32 = 4;
const PROCS: At = kernel::PROC_BASE as u32 * WORD;
const FILES: At = kernel::FILE_BASE as u32 * WORD;
const PIPES: At = kernel::PIPE_BASE as u32 * WORD;
const BLOCKS: At = kernel::BLOCK_BASE as u32 * WORD;
const WORKERS: At = kernel::WORKER_BASE as u32 * WORD;
const TERMINALS: At = kernel::TERMINAL_BASE as u32 * WORD;

macro_rules! rows {
    ($($(#[$about:meta])* $name:ident: $first:expr, $most:expr, $bytes:expr;)+) => {$(
        $(#[$about])*
        #[inline(always)]
        pub fn $name(number: i32) -> At {
            const { assert!(($most as u32).is_power_of_two()) };
            $first + (number as u32 & ($most as u32 - 1)) * $bytes
        }
    )+};
}
rows! {
    process_row: PROCS, kernel::MOST_PROCS, proc::WORDS;
    file_row: FILES, kernel::MAX_FILES, file::WORDS;
    pipe_row: PIPES, kernel::MOST_PIPES, pipe::WORDS;
    worker_row: WORKERS, kernel::MAX_WORKERS, worker::WORDS;
    terminal_row: TERMINALS, kernel::MAX_TERMINALS, terminal::WORDS;
    /// The word that says who has a data block.
    block_row: BLOCKS, kernel::MOST_BLOCKS, WORD;
}
/// A word of the store's head. The sum never goes round, and knowing that lets the engine add the offset for nothing.
#[inline(always)]
pub fn head(field: u32) -> At {
    unsafe { at::head().unchecked_add(field) }
}
// A page chooses the sizes of these when it starts, and makes sure that a cut number stays inside the memory.
#[inline(always)]
pub fn inode_row(ino: i32) -> At {
    at::inodes() + (ino as u32 & at::inode_mask()) * inode::WORDS
}
#[inline(always)]
pub fn dentry_row(entry: i32) -> At {
    at::dentries() + (entry as u32 & at::dentry_mask()) * dentry::WORDS
}
#[inline(always)]
pub fn handle_row(number: i32) -> At {
    at::handles() + (number as u32 & at::handle_mask()) * handle::WORDS
}
/// The bytes of a data block.
#[inline(always)]
pub fn block_at(block: i32) -> At {
    at::block_bytes()
        + (block as u32 & (kernel::MOST_BLOCKS as u32 - 1)) * kernel::BLOCK_BYTES as u32
}
