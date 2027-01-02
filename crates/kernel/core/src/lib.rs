//! The calls of the kernel. There is one instance for each Worker, without state of its own: who is calling comes with every
//! call, and everything else is in the tables that all Workers share.
//!
//! A feature has a folder here with its calls, and its name is in this list. Its calls are the functions with
//! `#[unsafe(no_mangle)]` in it, and there is no other list of them. The only other unsafe things here are the few functions in
//! assembly below, which load what a call left for its caller. `ground` has everything else that touches the memory.
#![no_std]
#![feature(asm_experimental_arch)]

mod alarms;
mod apps;
mod asks;
mod attributes;
mod burial;
mod calls;
mod clock;
mod commands;
mod create;
mod cuts;
mod descriptors;
mod disk;
mod ends;
mod entries;
mod epoll;
mod events;
mod exec;
mod facts;
mod fifos;
mod files;
mod filled;
mod fills;
mod first;
mod folder;
mod futexes;
mod groups;
mod handlers;
mod held;
mod inodes;
mod ioctl;
mod jobs;
mod kill;
mod leaf;
mod lent;
mod limits;
mod listing;
mod loads;
mod locks;
mod long_times;
mod long_writes;
mod making;
mod mappings;
mod masks;
mod memories;
mod memory_files;
mod memory_groups;
mod missed;
mod mounts;
mod names;
mod needs;
mod notices;
mod objects;
mod outside;
mod outside_calls;
mod pages;
mod path;
mod pipes;
mod polls;
mod positions;
mod proc;
mod process_files;
mod processes;
mod programs;
mod reads;
mod ready;
mod renewals;
mod reopen;
mod rights;
mod room;
mod rooted;
mod saves;
mod shares;
mod signal_files;
mod signals;
mod sockets;
mod spawns;
mod stat;
mod system;
mod terminals;
mod threads;
mod timers;
mod undone_opens;
mod volumes;
mod waits;
mod watches;
mod whole_path;
mod workers;
mod writes;

/// A panic is a trap. The host then treats this Worker as lost.
#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

// Rust has no way to return more than one value, so two small functions load what `stat_into` and `fstat_into` found: inode, mode,
// user, group, links and the device or the pages in three pairs, then the size and the three times in nanoseconds. After an error
// they mean nothing.

// The bridge takes the low and high halves of the first three registers separately.
const _: () = {
    use abi::layout::found;
    const WORD: u32 = size_of::<u32>() as u32;
    assert!(found::MODE == found::FILE + WORD);
    assert!(found::GID == found::UID + WORD);
    assert!(found::DEVICE_OR_PAGES == found::LINKS + WORD);
};

// The Found row checks the bounds of each field. On an error the loads use address zero
// instead, so they fit in the first page and the bridge ignores those registers.
macro_rules! found_call {
    ($($line:expr,)+) => {
        core::arch::global_asm!(
            $($line,)+
            file = const abi::layout::found::FILE,
            uid = const abi::layout::found::UID,
            links = const abi::layout::found::LINKS,
            size = const abi::layout::found::SIZE,
            accessed = const abi::layout::found::ACCESSED,
            modified = const abi::layout::found::MODIFIED,
            changed = const abi::layout::found::CHANGED,
        );
    };
}
/// From the result on the operand stack to all of that. `$local` is an i32 to keep the place in.
macro_rules! load_found {
    ($local:literal) => {
        concat!(
            "local.tee ",
            $local,
            "\ni32.const 0\nlocal.get ",
            $local,
            "\ni32.const 0\ni32.lt_s\ni32.select\n",
            // Any place with enough bytes behind it will do then.
            "local.get ",
            $local,
            "\ni32.const 0\nlocal.get ",
            $local,
            "\ni32.const 0\ni32.gt_s\ni32.select\n",
            "local.tee ",
            $local,
            "\ni64.load {file}\n",
            "local.get ",
            $local,
            "\ni64.load {uid}\n",
            "local.get ",
            $local,
            "\ni64.load {links}\n",
            "local.get ",
            $local,
            "\ni64.load {size}\n",
            "local.get ",
            $local,
            "\ni64.load {accessed}\n",
            "local.get ",
            $local,
            "\ni64.load {modified}\n",
            "local.get ",
            $local,
            "\ni64.load {changed}",
        )
    };
}
found_call!(
    ".functype stat_into (i32, i32, i32, i32, v128, v128, v128, v128) -> (i32)",
    ".globl stat",
    ".type stat, @function",
    "stat:",
    ".functype stat (i32, i32, i32, i32, v128, v128, v128, v128) -> (i32, i64, i64, i64, i64, i64, i64, i64)",
    ".local i32",
    "local.get 0",
    "local.get 1",
    "local.get 2",
    "local.get 3",
    "local.get 4",
    "local.get 5",
    "local.get 6",
    "local.get 7",
    "call stat_into",
    load_found!("8"),
    "end_function",
    ".export_name stat, stat",
);
found_call!(
    ".functype fstat_into (i32, i32) -> (i32)",
    ".globl fstat",
    ".type fstat, @function",
    "fstat:",
    ".functype fstat (i32, i32) -> (i32, i64, i64, i64, i64, i64, i64, i64)",
    "local.get 0",
    "local.get 1",
    "call fstat_into",
    load_found!("0"),
    "end_function",
    ".export_name fstat, fstat",
);

// The same for `prlimit`, which answers two numbers of 64 bits, see `limits.rs`.
core::arch::global_asm!(
    ".functype prlimit_into (i32, i32, i32, i32, i64, i64) -> (i32)",
    ".globl prlimit",
    ".type prlimit, @function",
    "prlimit:",
    ".functype prlimit (i32, i32, i32, i32, i64, i64) -> (i32, i64, i64)",
    "local.get 0",
    "local.get 1",
    "local.get 2",
    "local.get 3",
    "local.get 4",
    "local.get 5",
    "call prlimit_into",
    "local.tee 0",
    "i32.const 0",
    "local.get 0",
    "i32.const 0",
    "i32.lt_s",
    "i32.select",
    "local.get 0",
    "i32.const 0",
    "local.get 0",
    "i32.const 0",
    "i32.gt_s",
    "i32.select",
    "local.tee 0",
    "i64.load 0",
    "local.get 0",
    "i64.load 8",
    "end_function",
    ".export_name prlimit, prlimit",
);

// 64 bytes from the stage, see `Area::staged`.
core::arch::global_asm!(
    ".functype staged (i32, i32) -> (i32)",
    ".globl take",
    ".type take, @function",
    "take:",
    ".functype take (i32, i32) -> (v128, v128, v128, v128)",
    "local.get 0",
    "local.get 1",
    "call staged",
    "local.tee 0",
    "v128.load 0:p2align=0",
    "local.get 0",
    "v128.load 16:p2align=0",
    "local.get 0",
    "v128.load 32:p2align=0",
    "local.get 0",
    "v128.load 48:p2align=0",
    "end_function",
    ".export_name take, take",
);
// `wait` answers five numbers, see `ends.rs`. The last one is a long one.
core::arch::global_asm!(
    ".functype wait_into (i32, i32, i32, i32) -> (i32)",
    ".globl wait",
    ".type wait, @function",
    "wait:",
    ".functype wait (i32, i32, i32, i32) -> (i32, i32, i32, i32, i64)",
    "local.get 0",
    "local.get 1",
    "local.get 2",
    "local.get 3",
    "call wait_into",
    "local.tee 0",
    "i32.load 0",
    "local.get 0",
    "i32.load 4",
    "local.get 0",
    "i32.load 8",
    "local.get 0",
    "i32.load 12",
    "local.get 0",
    "i64.load 16",
    "end_function",
    ".export_name wait, wait",
);
// `open_publication` answers four words, see `memory_groups/areas.rs`.
core::arch::global_asm!(
    ".functype open_publication_into (i32, i32, i32) -> (i32)",
    ".globl open_publication",
    ".type open_publication, @function",
    "open_publication:",
    ".functype open_publication (i32, i32, i32) -> (i32, i32, i32, i32)",
    "local.get 0",
    "local.get 1",
    "local.get 2",
    "call open_publication_into",
    "local.tee 0",
    "i32.load 0",
    "local.get 0",
    "i32.load 4",
    "local.get 0",
    "i32.load 8",
    "local.get 0",
    "i32.load 12",
    "end_function",
    ".export_name open_publication, open_publication",
);
// So does `take_signal`, see `masks.rs`.
core::arch::global_asm!(
    ".functype take_signal_into (i32, i32, i32) -> (i32)",
    ".globl take_signal",
    ".type take_signal, @function",
    "take_signal:",
    ".functype take_signal (i32, i32, i32) -> (i32, i32, i32, i32)",
    "local.get 0",
    "local.get 1",
    "local.get 2",
    "call take_signal_into",
    "local.tee 0",
    "i32.load 0",
    "local.get 0",
    "i32.load 4",
    "local.get 0",
    "i32.load 8",
    "local.get 0",
    "i32.load 12",
    "end_function",
    ".export_name take_signal, take_signal",
);
