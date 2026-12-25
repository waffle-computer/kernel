//! What there is in `/proc`: one line for each file, and nowhere else is its name, its kind or its mode.
use abi::layout::{FileType, ProcEntry};
use ground::bytes::Bytes;
use ground::tables::store::Mode;
use ground::text::{Text, count, pack};

pub const LONG: u32 = 8;

/// `Entry in Directory: Kind mode "name"`, in the order in which a listing has them. A file whose name is a number has none here.
macro_rules! shapes {
    ($($Entry:ident in $Directory:ident: $Kind:ident $mode:literal $($name:literal)?;)+) => {
        /// The kind of a file, and who may do what with it. What a descriptor may do is in its open file.
        #[inline(never)]
        pub fn mode_of(entry: ProcEntry) -> Mode {
            match entry {
                ProcEntry::Top => Mode::new(FileType::Dir, 0o555),
                ProcEntry::Fd => Mode::new(FileType::Link, 0),
                $(ProcEntry::$Entry => Mode::new(FileType::$Kind, $mode),)+
            }
        }
        /// The directory that it is in.
        #[inline(never)]
        pub fn directory_of(entry: ProcEntry) -> ProcEntry {
            match entry {
                ProcEntry::Top => ProcEntry::Top,
                ProcEntry::Fd => ProcEntry::Fds,
                $(ProcEntry::$Entry => ProcEntry::$Directory,)+
            }
        }
        /// Whether it is always called the same.
        #[inline(always)]
        pub fn has_name(entry: ProcEntry) -> bool {
            match entry {
                ProcEntry::Top | ProcEntry::Fd => false,
                $(ProcEntry::$Entry => const {
                    let names: &[&str] = &[$($name)?];
                    !names.is_empty()
                },)+
            }
        }
        /// The entry of a directory with this name.
        #[inline(never)]
        pub fn find(directory: ProcEntry, name: &Bytes) -> Option<ProcEntry> {
            $($(
                const { assert!($name.len() <= 2 * LONG as usize) };
                let is_it = directory == ProcEntry::$Directory
                    && name.len() == const { $name.len() as u32 }
                    && eight(name, 0) == const { pack($name.as_bytes(), 0) }
                    && eight(name, LONG) == const { pack($name.as_bytes(), LONG as usize) };
                if is_it {
                    return Some(ProcEntry::$Entry);
                }
            )?)+
            None
        }
        /// Writes the name of an entry, unless that is a number.
        #[inline(never)]
        pub fn say_name(text: Text, entry: ProcEntry) {
            match entry {
                ProcEntry::Top | ProcEntry::Fd => {}
                $(ProcEntry::$Entry => {
                    $(
                        text.part(const { pack($name.as_bytes(), 0) }, const { count($name.as_bytes(), 0) });
                        if const { $name.len() > LONG as usize } {
                            text.part(
                                const { pack($name.as_bytes(), LONG as usize) },
                                const { count($name.as_bytes(), LONG as usize) },
                            );
                        }
                    )?
                })+
            }
        }
    };
}
shapes! {
    Own in Top: Link 0o777 "self";
    Cpuinfo in Top: File 0o444 "cpuinfo";
    Loadavg in Top: File 0o444 "loadavg";
    Meminfo in Top: File 0o444 "meminfo";
    MachineStat in Top: File 0o444 "stat";
    Uptime in Top: File 0o444 "uptime";
    Sys in Top: Dir 0o555 "sys";
    SysKernel in Sys: Dir 0o555 "kernel";
    Osrelease in SysKernel: File 0o444 "osrelease";
    PidMax in SysKernel: File 0o644 "pid_max";
    Process in Top: Dir 0o555;
    Cmdline in Process: File 0o444 "cmdline";
    Comm in Process: File 0o644 "comm";
    Cwd in Process: Link 0o777 "cwd";
    Exe in Process: Link 0o777 "exe";
    Fds in Process: Dir 0o500 "fd";
    Root in Process: Link 0o777 "root";
    Stat in Process: File 0o444 "stat";
    Statm in Process: File 0o444 "statm";
    Status in Process: File 0o444 "status";
    Tasks in Process: Dir 0o555 "task";
    Task in Tasks: Dir 0o555;
    TaskComm in Task: File 0o644 "comm";
    TaskStat in Task: File 0o444 "stat";
    TaskStatus in Task: File 0o444 "status";
}
/// Eight bytes of a name from `from` on, with zeros after its end.
#[inline(always)]
fn eight(name: &Bytes, from: u32) -> u64 {
    let left = name.len().saturating_sub(from);
    if left == 0 {
        return 0;
    }
    cut(name.long(from), left)
}
/// The first `bytes` of eight, and zeros behind them.
#[inline(always)]
fn cut(long: u64, bytes: u32) -> u64 {
    if bytes >= LONG {
        long
    } else {
        long & (1u64.wrapping_shl(bytes * u8::BITS) - 1)
    }
}
/// The first `bytes` of these, and zeros from the first zero on.
#[inline(always)]
pub fn up_to_zero(long: u64, bytes: u32) -> u64 {
    /// 1 in each byte. The lowest zero is the first byte that borrows, so what is above it does not matter.
    const ONES: u64 = u64::MAX / u8::MAX as u64;
    let zeros = long.wrapping_sub(ONES) & !long & ONES << (u8::BITS - 1);
    cut(long, (zeros.trailing_zeros() / u8::BITS).min(bytes))
}

/// How many directories of `/proc` lead to it, with itself and without the root.
#[inline(always)]
pub fn depth_of(entry: ProcEntry) -> u32 {
    let mut depth = 0;
    let mut at = entry;
    while at != ProcEntry::Top {
        at = directory_of(at);
        depth += 1;
    }
    depth
}
/// Whether a process still has it when it has ended, until its parent has asked.
#[inline(always)]
pub fn is_of_zombies(entry: ProcEntry) -> bool {
    !matches!(
        entry,
        ProcEntry::Cwd | ProcEntry::Exe | ProcEntry::Root | ProcEntry::Fd
    )
}
/// Whether somebody can look for its end. Linux makes most texts piece by piece, and says for those that it has none.
#[inline(always)]
pub fn has_end(entry: ProcEntry) -> bool {
    let is_text = mode_of(entry).is(FileType::File);
    !is_text
        || matches!(
            entry,
            ProcEntry::Cmdline | ProcEntry::Osrelease | ProcEntry::PidMax
        )
}
