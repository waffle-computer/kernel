//! Who is calling, how often a program may call before it has to look at the clock, and how a call returns to its program. The host
//! has the first two in globals.
use crate::host;
use core::arch::{asm, global_asm};

mod kernel {
    // SAFETY: the kernel's module offers a function with this type. It takes a number, and answers 0 or 1.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn is_called(caller: u32) -> bool;
    }
}

// `current` says who is calling: the process's row, and its Worker's number above that. The host sets it when a process enters
// the instance. A program gets functions from this module and never the global.
global_asm!(".globaltype current, i32", ".globl current", "current:");

#[cfg(not(feature = "lane"))]
mod counts {
    use core::arch::{asm, global_asm};

    // `budget` is how many more calls the programs of this Worker may make before the next look at the clock, as the host counts
    // them. `masks` is the same for changes of the signal mask, which the host counts apart.
    global_asm!(
        ".globaltype budget, i32",
        ".import_module budget, turns",
        ".import_name budget, budget",
        ".globaltype masks, i32",
        "masks:",
    );
    // Every call of a program ends here when it breaks down, as by a full stack: `scripts/kernel-module.ts` puts a `catch` around
    // each exported function that comes to this. A program could catch the exception and go on although the call is only half done,
    // but it cannot catch a trap. The host finds the exception in `broken` when the program has left.
    global_asm!(
        ".globaltype broken, externref",
        ".import_module broken, turns",
        ".import_name broken, broken",
        ".globl cut_off",
        ".type cut_off, @function",
        "cut_off:",
        ".functype cut_off (externref) -> ()",
        "local.get 0",
        "global.set broken",
        "unreachable",
        "end_function",
    );
    macro_rules! global {
        ($get:ident $set:ident $name:literal) => {
            #[inline(always)]
            pub fn $get() -> i32 {
                let value: i32;
                // SAFETY: the global is made or imported above with this type. This leaves the operand stack as it was.
                unsafe { asm!(concat!("global.get ", $name), "local.set {}", out(local) value, options(readonly, nostack)) };
                value
            }
            #[inline(always)]
            pub fn $set(value: i32) {
                // SAFETY: as above, and it can be changed.
                unsafe { asm!("local.get {}", concat!("global.set ", $name), in(local) value, options(nostack)) };
            }
        };
    }
    global!(budget set_budget "budget");
    global!(masks set_masks "masks");
}
/// A program behind a lane has a Worker of its own, so nobody waits for its turn. Nothing is counted, and it is never time to look at
/// the clock. It can't catch what is thrown here either, so these calls need no net. And they must not have one: JavaScript has to
/// get back the exception that ends a call when a handler jumps out of it.
#[cfg(feature = "lane")]
mod counts {
    pub fn budget() -> i32 {
        i32::MAX
    }
    pub fn set_budget(_: i32) {}
    pub fn masks() -> i32 {
        0
    }
    pub fn set_masks(_: i32) {}
}
use counts::{budget, masks, set_budget, set_masks};

/// Who is calling, as each call of the kernel begins.
#[inline(always)]
pub fn caller() -> u32 {
    let value: u32;
    // SAFETY: as above. While a call waits, another process may borrow the instance. The host sets this back before the call goes
    // on, so within a call one look is as good as two.
    unsafe {
        asm!("global.get current", "local.set {}", out(local) value, options(pure, readonly, nostack))
    };
    value
}

/// Each call begins with this. When the budget is used up, it looks at the clock and may let others run. A long path counts as
/// several calls.
#[inline(always)]
pub fn turns(path_bytes: u32) {
    if budget() <= units(path_bytes) {
        give_way();
    }
}
/// Looks at the clock. When others have waited long enough they run now, and the host sets a new budget. This does not return to a
/// program that has ended meanwhile.
///
/// Not inlined, because every call has it.
#[inline(never)]
pub fn give_way() {
    set_budget(0);
    host::pause(0);
}
#[inline(always)]
fn units(path_bytes: u32) -> i32 {
    const PATH_PER_CALL_BITS: u32 = 7;
    1 + (path_bytes >> PATH_PER_CALL_BITS) as i32
}
/// Moving so many bytes counts as one call more.
const BYTES_PER_CALL_BITS: u32 = 14;
#[inline(always)]
pub fn spend(bytes: u32) {
    spend_between(0, bytes);
}
/// Many small arrivals in one WAITALL still count as a long read. Charge only the
/// boundaries crossed in this step, even if a boundary falls between two wakes.
#[inline(always)]
pub fn spend_between(before: u32, after: u32) {
    let used = (after >> BYTES_PER_CALL_BITS) - (before >> BYTES_PER_CALL_BITS);
    set_budget(budget() - used as i32);
}
/// A step has copied so many bytes in vain, and the call makes it once more. That counts as a call, however few they are: others can
/// bring it about each time, and a program that has ended would never get to look at the clock.
#[inline(never)]
pub fn begins_anew(bytes: u32) {
    spend(bytes);
    set_budget(budget() - units(0));
    turns(0);
}
#[cfg(feature = "lane")]
pub use stack::is_apart;
#[cfg(feature = "lane")]
mod stack {
    use core::arch::{asm, global_asm};

    // Not 0 while a call goes on that is on a stack of its own, which can wait. JavaScript sets it whenever a call begins or goes on.
    global_asm!(".globaltype apart, i32", ".globl apart", "apart:");

    /// JavaScript does not hear at once when such a call returns. For any other call it stands right behind.
    #[inline(always)]
    pub fn is_apart() -> bool {
        let value: i32;
        // SAFETY: the global is made above with this type. This leaves the operand stack as it was.
        unsafe {
            asm!("global.get apart", "local.set {}", out(local) value, options(readonly, nostack))
        };
        value != 0
    }
}
/// Whether a call that has moved so many bytes has to look at the clock before it moves more. It has not spent them yet.
#[inline(always)]
pub fn is_used_up_by(bytes: u32) -> bool {
    budget() <= (bytes >> BYTES_PER_CALL_BITS) as i32
}

/// What an export of this module returns to its program. Nobody makes one but the functions below, and they first run the signal
/// handlers that are due. So no call returns before a handler that waits has run, and nobody who writes one can forget it.
///
/// What a call tells the program has to be in its memory by then: a handler may look at it, and may never come back.
#[repr(transparent)]
#[must_use]
pub struct Done(i32);
impl Done {
    #[inline(always)]
    fn with(result: i32) -> Done {
        #[cfg(feature = "lane")]
        if is_apart() {
            host::over(result);
        }
        Done(result)
    }
}
/// Ends a call that needed no JavaScript, with its result.
#[inline(always)]
pub fn finish(call: Call, path_bytes: u32, result: i32) -> Done {
    set_budget(budget() - units(path_bytes));
    taken(call);
    returns(result)
}
/// The host makes this call, because it is about a folder of the computer or only the host can make it. For one with a path, that and
/// its length.
#[inline(always)]
pub fn elsewhere(call: Call, path: u32, bytes: u32, make: impl FnOnce() -> i32) -> Done {
    missed(call, path, bytes);
    returns(make())
}
/// The end of every call. Whether something waits for the program is in the tables, and somebody may have sent it during the call.
#[inline(always)]
pub fn returns(result: i32) -> Done {
    if kernel::is_called(caller()) {
        host::run_handlers();
    }
    Done::with(result)
}
/// The end of a call with which the program says that no handler may run now, because it is about to call one, or has just done so.
#[inline(always)]
pub fn returns_quietly(result: i32) -> Done {
    Done::with(result)
}
/// The same as [`turns`] for a change of the signal mask.
#[inline(always)]
pub fn mask_turns() {
    const A_TURN: i32 = 256;
    let made = masks() + 1;
    set_masks(if made < A_TURN { made } else { 0 });
    if made == A_TURN {
        give_way();
    }
}

/// The calls, by the numbers that a test counts them with.
#[derive(Clone, Copy)]
pub enum Call {
    Open = 0,
    OpenPrivately = 1,
    Close = 2,
    Dup = 3,
    DupTo = 4,
    Stat = 5,
    Mask = 6,
    Read = 7,
    Write = 8,
    Pipe = 9,
    Wait = 10,
    Sleep = 11,
    MakeDirectory = 12,
    MakeDirectoryPrivately = 13,
    Link = 14,
    RemoveDirectory = 15,
    Rename = 16,
    Symlink = 17,
    Unlink = 18,
    StatShort = 19,
    StatOpen = 20,
    StatOpenShort = 21,
    SetMode = 22,
    SetModeOpen = 23,
    SetTimes = 24,
    SetTimesOpen = 25,
    Access = 26,
    List = 27,
    ReadLink = 28,
    Seek = 29,
    Tell = 30,
    SetSizeOpen = 31,
    SetSize = 32,
    ReadAt = 33,
    WriteAt = 34,
    Save = 35,
    SaveData = 36,
    SaveAll = 37,
    Kill = 38,
    KillGroup = 39,
    Probe = 40,
    Pid = 41,
    Parent = 42,
    Group = 43,
    Session = 44,
    SetGroup = 45,
    NewSession = 46,
    Signal = 47,
    ThreadId = 48,
    ThreadIdOf = 49,
    ThreadKill = 50,
    ThreadExit = 51,
    WaitForWord = 52,
    WaitForLong = 53,
    Wake = 54,
    CloseWithExec = 55,
    FdStat = 56,
    SetFlags = 57,
    Renumber = 58,
    Umask = 59,
    Suspend = 60,
    Pending = 61,
    SpawnThread = 62,
    TakeSignal = 63,
    ClaimSignal = 64,
    Limit = 65,
    Flock = 66,
    Lock = 67,
    MakeFifo = 68,
    Poll = 69,
    SocketPair = 70,
    Socket = 71,
    Bind = 72,
    Listen = 73,
    Connect = 74,
    Accept = 75,
    OwnName = 76,
    PeerName = 77,
    GetOption = 78,
    SetOption = 79,
    Shutdown = 80,
    Send = 81,
    SendTo = 82,
    SendMessage = 83,
    Receive = 84,
    ReceiveFrom = 85,
    ReceiveMessage = 86,
    Eventfd = 87,
    TimerfdCreate = 88,
    TimerfdSettime = 89,
    TimerfdGettime = 90,
    Signalfd = 91,
    EpollCreate = 92,
    EpollCtl = 93,
    EpollWait = 94,
    InotifyInit = 95,
    InotifyAddWatch = 96,
    InotifyRmWatch = 97,
    PidfdOpen = 98,
    GoTo = 99,
    GoToOpen = 100,
    WorkingDirectory = 101,
    Terminal = 102,
    OpenTerminal = 103,
    Room = 104,
    RoomOpen = 105,
    Alarm = 106,
    SetAlarm = 107,
    System = 108,
    Reboot = 109,
    Advise = 110,
    OfHost = 111,
    NameOfHost = 112,
    ChildrenTime = 113,
    MemfdCreate = 114,
    GetSeals = 115,
    AddSeals = 116,
    Allocate = 117,
    #[cfg(not(feature = "lane"))]
    MapShared = 118,
}
// Say whether a call needed JavaScript. Only in the build for tests.
// SAFETY: a test offers this function with this type. It takes numbers, and looks at the address itself.
#[cfg(feature = "checked")]
#[link(wasm_import_module = "test")]
unsafe extern "C" {
    safe fn tell(call: i32, needed: i32, path: u32, bytes: u32);
}
#[inline(always)]
pub fn taken(_call: Call) {
    #[cfg(feature = "checked")]
    tell(_call as i32, 0, 0, 0);
}
/// The same for one that did, and where its path is.
#[inline(always)]
pub fn missed(_call: Call, _path: u32, _bytes: u32) {
    #[cfg(feature = "checked")]
    tell(_call as i32, 1, _path, _bytes);
}
