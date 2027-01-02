//! Where the store's tables are, in bytes, and how large they are. A page chooses their sizes when it starts, so the module is
//! told with its instance, in numbers that never change after that.
//!
//! `kernel/core/tables.ts` promises for them: each table is aligned to 64 bytes or to its row, none is at 0, all of them are in
//! the memory with as many rows as it says, `MOST_PROCS` rows of processes would also be, a number that is cut with a mask leads to
//! a place in the memory, and the areas of the Workers are behind everything else, from `areas` on. One of them is for the Worker
//! that has this instance, and begins at `area`. No other one uses it.
use core::arch::{asm, global_asm};

macro_rules! told {
    ($($name:ident)+) => {$(
        global_asm!(
            concat!(".globaltype at_", stringify!($name), ", i32, immutable"),
            concat!(".import_module at_", stringify!($name), ", at"),
            concat!(".import_name at_", stringify!($name), ", ", stringify!($name)),
        );
        #[inline(always)]
        pub(crate) fn $name() -> u32 {
            let value: u32;
            // SAFETY: it only reads a global of this module that never changes, and leaves the operand stack as it was.
            unsafe { asm!(concat!("global.get at_", stringify!($name)), "local.set {}", out(local) value, options(pure, nomem, nostack, preserves_flags)) };
            value
        }
    )+};
}
told! {
    head undo buckets inodes dentries handles areas area
    bucket_mask inode_mask dentry_mask handle_mask
    inode_count dentry_count handle_count page_count
    processes pipes blocks mask_words rings block_bytes
    page_table page_area
    losses stays
    processors
    group_rows group_row_count
}
