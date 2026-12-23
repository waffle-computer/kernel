//! Where the store's tables are, in bytes, and how large they are. A page chooses their sizes when it starts, so the module is
//! told with its instance, in numbers that never change after that.
use core::arch::{asm, global_asm};

macro_rules! told {
    ($($name:ident)+) => {$(
        global_asm!(
            concat!(".globaltype at_", stringify!($name), ", i32, immutable"),
            concat!(".import_module at_", stringify!($name), ", at"),
            concat!(".import_name at_", stringify!($name), ", ", stringify!($name)),
        );
        #[inline(always)]
        pub fn $name() -> u32 {
            let value: u32;
            unsafe { asm!(concat!("global.get at_", stringify!($name)), "local.set {}", out(local) value, options(pure, nomem, nostack, preserves_flags)) };
            value
        }
    )+};
}
told! {
    head undo buckets inodes dentries handles areas
    bucket_mask inode_mask dentry_mask handle_mask
    inode_count dentry_count handle_count page_count
    processes pipes blocks mask_words rings block_bytes
    page_table page_area
}
