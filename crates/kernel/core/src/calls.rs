//! What the part beside each program calls. Numbers become types here, and nowhere behind this: `caller` is the row of a thread,
//! and its Worker's number above that. Each call answers as [`Answer`] says.
use crate::ends::go_on_after_cut;
use crate::files::{self, Wanted};
use crate::outside::{self, Onward};
use crate::path::{SLASH, Who, charge_links};
use crate::pipes::End;
use crate::rights::settled;
use crate::rooted::is_rooted;
use crate::stat::{Head64, Question, stat};
use crate::threads::NO_THREAD;
use crate::workers::demand_if_queued;
use abi::layout::{Errno, FileKind, FileType, Job, VERSION, area, broken, caller, open_how};
use abi::times::{Milliseconds, Moment};
use abi::{Answer, LED, ON_STAGE, REGISTERS, Refusal, Small, start};
use core::arch::wasm32::{u8x16_extract_lane, v128};
use core::ops::Range;
use ground::ids::{Fd, FileId, HandleId, InodeId, Node, Owner, Slot, WorkerId};
use ground::lock::{self, Outside, Quiet};
use ground::packed::Packed;
use ground::tables::area::{Area, LONGEST_PATH, Loaded, Side};
use ground::tables::files::{Descriptor, File};
use ground::tables::global;
use ground::tables::processes::{Process, SignalSet};
use ground::word::{OrZero, Word};
use ground::{Cut, Place};

pub use abi::start::AT_CWD;
/// The first descriptor behind the program's input, output and errors. Libraries look for what the host has opened from here on.
pub const AFTER_THE_USUAL: u32 = 3;

/// Of all numbers that this module shares with TypeScript. A page refuses a module that says another one than its own.
#[unsafe(no_mangle)]
pub extern "C" fn version() -> i32 {
    VERSION
}

/// The start of a call that takes the lock.
#[inline(always)]
#[expect(clippy::disallowed_methods, reason = "this is the start of the call")]
pub fn begin(caller: u32) -> (Caller, Outside) {
    (Caller::of(caller), Outside::at_the_start())
}

/// A call of this Worker was cut off, whoever made it. See [`lock::abandon`]. It may have been ending a process of which no thread is
/// left, or taking it to its next program. Nobody else would go on with that, so this Worker does it before others get the lock.
#[unsafe(no_mangle)]
pub extern "C" fn abandon(caller: u32, now: Moment) {
    let (me, mut outside) = begin(caller);
    lock::abandon(&mut outside, me.worker, |locked| {
        // After a broken table nobody knows what else is wrong, and nothing goes on.
        if global::broken().is(broken::NONE) {
            go_on_after_cut(locked, now);
        }
    });
    demand_if_queued();
}

/// Who makes a call.
#[derive(Clone, Copy)]
pub struct Caller {
    pub slot: Slot,
    /// The row of its process, which has the descriptors, the directory and the user.
    pub process: &'static Process,
    /// Its own row, with its signal mask. For the first thread of a process both are the same.
    pub thread: &'static Process,
    /// The Worker that runs its program, or the page, which calls for processes of its own.
    pub worker: Owner,
}
impl Caller {
    #[inline(always)]
    pub fn of(caller: u32) -> Caller {
        let worker = owner_of(caller);
        let slot = Slot::at(caller & caller::SLOT);
        let thread = slot.row();
        Caller {
            slot,
            process: thread.home().get().row(),
            thread,
            worker,
        }
    }
    /// The number that says all of this, for a function that isn't inlined.
    #[inline(always)]
    pub fn number(self) -> u32 {
        self.slot.index() | self.worker.index() << caller::SLOT_BITS
    }
    #[inline(always)]
    pub fn area(self) -> &'static Area {
        self.worker.area()
    }
    /// Puts a time onto the stage, for whoever called. `index` says which one of several it is.
    #[inline(always)]
    pub fn tell_time(self, index: u32, Milliseconds(time): Milliseconds) {
        const BYTES: u32 = size_of::<f64>() as u32;
        self.area().stage().put_long(index * BYTES, time.to_bits());
    }
    /// The word of a descriptor.
    #[inline(always)]
    pub fn place(self, fd: Fd) -> &'static Word<OrZero<Descriptor>> {
        self.process.fds().at(fd.index())
    }
    /// What the program calls `fd`, if that is open.
    #[inline(always)]
    pub fn descriptor(self, fd: i32) -> Option<Descriptor> {
        Fd::from_program(fd).and_then(|fd| self.place(fd).get())
    }
    /// Whether the host has opened one of these.
    #[inline(always)]
    pub fn has_of_host(self, mut fds: Range<u32>) -> bool {
        fds.any(|fd| {
            let descriptor = self.place(Fd::at(fd)).get();
            descriptor.is_some_and(Descriptor::is_of_host)
        })
    }
    /// The file at `fd`, for a call that does something with it. What `O_PATH` opened is only a name.
    #[inline(always)]
    pub fn file(self, fd: i32) -> Result<&'static File, Errno> {
        let file = self.descriptor(fd).ok_or(Errno::EBADF)?.file().row();
        if file.flags().get().is_path_only() {
            return Err(Errno::EBADF);
        }
        Ok(file)
    }
    #[inline(always)]
    pub fn has_threads(self) -> bool {
        !self.process.threads().is(0)
    }
    /// Whether an unlocked lookup can rely on the descriptor staying open. A late load of the live count could see zero
    /// after a sibling closed the file and exited. Only the first thread can start the first sibling. It sets `last_thread`
    /// before that sibling can run, and only `exec` clears it, once the old threads are gone. A child inherits it at fork.
    #[inline(always)]
    pub fn is_alone(self) -> bool {
        self.process.last_thread().is(NO_THREAD)
    }
    /// The directory that the process works in. Under the lock it stays there.
    #[inline(always)]
    pub fn works_in(self, quiet: Quiet) -> Result<Node, Refusal> {
        node_of(Some(quiet), self.directory(AT_CWD).ok_or(Errno::EBADF)?)
    }
    /// The open file at one of the numbers that say where a path starts.
    #[inline(always)]
    pub fn directory(self, directory: i32) -> Option<FileId> {
        match directory {
            AT_CWD => self.process.cwd().get(),
            start::KEPT => self.thread.uses().get(),
            start::KEPT_TOO => self.thread.uses_too().get(),
            fd => self.descriptor(fd).map(Descriptor::file),
        }
    }
}
/// The file of the store or of `/proc` that is open there.
#[inline(always)]
pub fn node_of(quiet: Option<Quiet>, file: FileId) -> Result<Node, Refusal> {
    let open = file.row();
    Behind::of(open.kind().get()).stored_or(quiet, open, Errno::ENOTDIR)?;
    node_at(quiet, handle_of(quiet, open)?)
}
/// [`node_of`] once for all calls that have the lock.
#[inline(never)]
fn locked_node_of(quiet: Quiet, file: FileId) -> Packed<Result<Node, Refusal>> {
    Packed::new(node_of(Some(quiet), file))
}
/// What kind of file is open there, with the same rule as [`handle_of`].
#[inline(always)]
pub fn kind_of(quiet: Option<Quiet>, file: &File) -> Result<FileKind, Refusal> {
    match quiet {
        Some(quiet) => Ok(file.open_kind(quiet)),
        None => file
            .kind()
            .get()
            .filter(|&kind| kind != FileKind::Free)
            .ok_or(ANOTHER_BY_NOW),
    }
}
/// The handle of a file of the store. Without the lock another Worker may end the process and close the file at any moment, so
/// what is missing then is no proof, and the caller looks again with the lock.
#[inline(always)]
pub fn handle_of(quiet: Option<Quiet>, file: &File) -> Result<HandleId, Refusal> {
    match quiet {
        Some(quiet) => Ok(file.open_handle(quiet)),
        None => file.handle().get().ok_or(ANOTHER_BY_NOW),
    }
}
/// What the handle is for, with the same rule as [`handle_of`].
#[inline(always)]
pub fn node_at(quiet: Option<Quiet>, handle: HandleId) -> Result<Node, Refusal> {
    match quiet {
        Some(quiet) => Ok(handle.open_node(quiet)),
        None => handle.row().node().get().ok_or(ANOTHER_BY_NOW),
    }
}
/// The same for a file that has to be one of the store.
#[inline(always)]
pub fn inode_at(quiet: Option<Quiet>, handle: HandleId) -> Result<InodeId, Refusal> {
    match (quiet, handle.row().node().get()) {
        (Some(quiet), _) => Ok(handle.open_inode(quiet)),
        (None, Some(Node::Stored(inode))) => Ok(inode),
        (None, _) => Err(ANOTHER_BY_NOW),
    }
}
/// The same for a file with bytes.
#[inline(always)]
pub fn bytes_at(quiet: Option<Quiet>, handle: HandleId) -> Result<InodeId, Refusal> {
    let inode = inode_at(quiet, handle)?;
    match quiet {
        Some(quiet) => Ok(inode.with_bytes(quiet)),
        None if inode.row().mode().get().is(FileType::File) => Ok(inode),
        None => Err(ANOTHER_BY_NOW),
    }
}
#[inline(always)]
fn owner_of(caller: u32) -> Owner {
    // An errno packed as a slot must not alias another process or become the page.
    let owner = caller >> caller::SLOT_BITS;
    if owner >= Owner::MOST || caller & caller::SLOT >= Slot::count() {
        ground::host::bad_caller(caller);
    }
    Owner::at(owner)
}
/// For what only Workers do. The page has no business there.
#[inline(always)]
pub fn worker_of(caller: u32) -> WorkerId {
    owner_of(caller).as_worker()
}
/// What is behind an open file, and so what its end does.
pub enum Behind {
    /// A handle of the store.
    Store,
    /// One end of a pipe.
    Pipe(End),
    /// A name in the store, and a pipe.
    Fifo,
    /// The side of a terminal for the programs that run in it, and the one that types and looks.
    Tty,
    Master,
    /// An `eventfd`.
    Event,
    /// A `timerfd`.
    Timer,
    /// A `signalfd`.
    Signals,
    Epoll,
    Socket,
    /// A descriptor of `inotify`.
    Watching,
    /// What `pidfd_open` makes.
    Process,
    /// In a folder of the computer, whose files are not in the tables. Whoever knows them makes the whole call.
    Folder,
    /// The file is closed. Nobody has it open, so only a call without the lock can see that, and it finds another file when it begins
    /// anew, or none.
    Elsewhere,
}
impl Behind {
    /// Goes on for a file of the store. Everything else answers `otherwise`: it has no place on a disk, no bytes at a position and no
    /// times or mode of its own.
    #[inline(always)]
    pub fn stored_or(
        self,
        quiet: Option<Quiet>,
        file: &File,
        otherwise: Errno,
    ) -> Result<(), Refusal> {
        match self {
            Behind::Store => Ok(()),
            Behind::Pipe(_)
            | Behind::Fifo
            | Behind::Tty
            | Behind::Master
            | Behind::Event
            | Behind::Timer
            | Behind::Signals
            | Behind::Epoll
            | Behind::Socket
            | Behind::Watching
            | Behind::Process => Err(otherwise.into()),
            Behind::Folder => Err(Refusal::Outside),
            Behind::Elsewhere if quiet.is_none() => Err(ANOTHER_BY_NOW),
            Behind::Elsewhere => file.broken(Place::InvalidOpenFileKind),
        }
    }
    /// This names every kind there is. Whoever adds one gives it a name of its own in `Behind`, and then the compiler shows each
    /// place that has to know what it does.
    #[inline(always)]
    pub fn of(kind: Option<FileKind>) -> Behind {
        let Some(kind) = kind else {
            return Behind::Elsewhere;
        };
        match kind {
            FileKind::Regular
            | FileKind::Directory
            | FileKind::Device
            | FileKind::Image
            | FileKind::Computed => Behind::Store,
            FileKind::PipeRead => Behind::Pipe(End::Read),
            FileKind::PipeWrite => Behind::Pipe(End::Write),
            FileKind::Tty => Behind::Tty,
            FileKind::Master => Behind::Master,
            FileKind::Event => Behind::Event,
            FileKind::Timer => Behind::Timer,
            FileKind::Signal => Behind::Signals,
            FileKind::Epoll => Behind::Epoll,
            FileKind::Socket => Behind::Socket,
            FileKind::Inotify => Behind::Watching,
            FileKind::Process => Behind::Process,
            FileKind::Fifo => Behind::Fifo,
            FileKind::Folder => Behind::Folder,
            FileKind::Free => Behind::Elsewhere,
        }
    }
}
/// Whether an open file of this kind has a handle of the store behind it.
#[inline(always)]
pub fn is_stored(kind: Option<FileKind>) -> bool {
    matches!(Behind::of(kind), Behind::Store)
}

// The stage, see `ground::tables::area`

/// 64 bytes of a program onto the stage: a piece of a path, or of what it writes.
#[unsafe(no_mangle)]
pub extern "C" fn put(caller: u32, offset: u32, a: v128, b: v128, c: v128, d: v128) {
    Head64(a, b, c, d).put(owner_of(caller).area().staged(offset));
}
#[unsafe(no_mangle)]
pub extern "C" fn put_long(caller: u32, offset: u32, value: u64) {
    owner_of(caller).area().staged(offset).put_long(0, value);
}
/// Where 64 bytes are that `take` in `lib.rs` loads.
#[unsafe(no_mangle)]
pub extern "C" fn staged(caller: u32, offset: u32) -> Loaded {
    owner_of(caller).area().staged(offset).into()
}
/// 8 bytes from the stage.
#[unsafe(no_mangle)]
pub extern "C" fn take_long(caller: u32, offset: u32) -> u64 {
    owner_of(caller).area().staged(offset).long(0)
}
/// Keeps the lower half of an answer for JavaScript, which gets only the upper one. The build makes a second version of each call
/// that answers with an i64, and that one ends with this, see `forJavaScript` in `packages/waffle/scripts/kernel-module.ts`.
#[unsafe(no_mangle)]
pub extern "C" fn keep_more(more: u32) {
    Area::own().more().put(more);
}

// Paths

/// A path as a program gives it.
#[derive(Clone, Copy)]
pub struct Given {
    /// Where it starts when it is relative: a descriptor or `AT_CWD`.
    pub directory: i32,
    pub follow: bool,
    /// How many there are, or where they wait, see `abi::ON_STAGE` and `abi::LED`.
    pub bytes: u32,
    path: Head64,
    /// It is the second text of a call. Those wait beside the stage, see `Aside`.
    is_aside: bool,
    /// It goes on where the last try has left a folder of the computer.
    led: Option<Onward>,
}
impl Given {
    #[inline(always)]
    pub fn new(directory: i32, follow: bool, bytes: u32, path: Head64) -> Given {
        Given {
            directory,
            follow,
            bytes,
            path,
            is_aside: false,
            led: None,
        }
    }
    /// Puts its text beside the stage, because a walk along the first path writes on it. Answers how many bytes that are, and what
    /// finds them there.
    #[inline(always)]
    pub fn put_aside(self, area: &Area) -> (u32, Given) {
        let bytes = self.bytes & !ON_STAGE;
        if self.is_on_stage() {
            let text = area.stage().part(area::PATH_BYTES, bytes.min(LONGEST_PATH));
            area.aside().take(text);
        } else {
            self.path.put(area.aside());
        }
        let is_aside = true;
        (bytes, Given { is_aside, ..self })
    }
    /// The one that is there already, from the two numbers that came with it. No call follows a link that is its last name.
    #[inline(always)]
    pub fn beside(area: &Area, directory: i32, bytes: u32) -> Given {
        Given {
            is_aside: true,
            ..Given::new(directory, false, bytes, Head64::at(area.aside()))
        }
    }
    /// The same with the start of the path, when that is not in registers yet. To look at it again changes nothing.
    #[inline(always)]
    pub fn loaded(self, me: Caller) -> Given {
        if self.bytes & ON_STAGE == 0 {
            return self;
        }
        let area = me.area();
        let from = if self.is_aside {
            area.aside()
        } else {
            area.staged(0)
        };
        let led = if self.bytes == LED {
            Some(Onward::of(area, self.side()))
        } else {
            None
        };
        Given {
            // Masked in both cases, so that the compiler sees that another look here is for nothing.
            bytes: led.map_or(self.bytes, |on| on.bytes) & !ON_STAGE,
            path: Head64::at(from),
            led,
            ..self
        }
    }
    /// Whether it is where walks write, and not in registers. Another try finds it there only if nothing has written over it.
    #[inline(always)]
    pub fn is_on_stage(self) -> bool {
        self.bytes > REGISTERS
    }
    /// Whether following it leaves only its last name there, as for a path of the page that must not leave a folder.
    #[inline(always)]
    pub fn is_used_up(self, me: Caller) -> bool {
        self.is_on_stage()
            && me.worker == Owner::PAGE
            && is_rooted(me.area().asked().at(self.is_aside as u32))
    }
    #[inline(always)]
    fn side(self) -> Side {
        if self.is_aside {
            Side::Second
        } else {
            Side::First
        }
    }
    /// What it asks. Under the lock nobody changes the directory where it starts.
    #[inline(always)]
    pub fn by(self, quiet: Quiet, me: Caller) -> Result<Question, Refusal> {
        settled(
            quiet,
            me,
            self.loaded(me).asked(Some(quiet), me)?,
            self.is_aside,
        )
    }
    /// The same without the lock. Nothing when another thread could go to another directory meanwhile, or put another file at the
    /// descriptor: then somebody else gets the rows that lead to the old one. To read them again wouldn't show that for certain,
    /// because the same row may be there again.
    #[inline(always)]
    pub fn alone(self, me: Caller) -> Option<Result<Question, Refusal>> {
        let given = self.loaded(me);
        if !given.is_absolute() && !me.is_alone() {
            return None;
        }
        match given.asked(None, me) {
            // The process may be ending, and its files are closing.
            Err(ANOTHER_BY_NOW) => None,
            asked => Some(asked),
        }
    }
    #[inline(always)]
    fn asked(self, quiet: Option<Quiet>, me: Caller) -> Result<Question, Refusal> {
        can_be_path(self.bytes)?;
        let start = match self.start(quiet, me)? {
            Start::At(node) => node,
            Start::Outside(file) => return Err(self.begin_outside(quiet, me, file)),
        };
        Ok(Question {
            area: me.area(),
            who: Who::of(me.process),
            thread: me.thread,
            start,
            bytes: self.bytes,
            follow: self.follow,
            path: self.path.cut(self.bytes),
            passed: self.led.map_or(0, |on| on.passed),
        })
    }
    #[inline(always)]
    fn is_absolute(self) -> bool {
        u8x16_extract_lane::<0>(self.path.0) == SLASH
    }
    #[inline(always)]
    fn start(self, quiet: Option<Quiet>, me: Caller) -> Result<Start, Refusal> {
        if self.is_absolute() {
            return Ok(Start::At(Node::ROOT));
        }
        if let Some(on) = self.led {
            return on.start(quiet).map(Start::At);
        }
        if me.worker == Owner::PAGE
            && let Some(directory) = me.area().asked().at(self.is_aside as u32).from().get()
        {
            return Ok(Start::At(directory));
        }
        let file = me.directory(self.directory).ok_or(Errno::EBADF)?;
        let node = match quiet {
            Some(quiet) => locked_node_of(quiet, file).unpack(),
            None => node_of(None, file),
        };
        match node {
            Err(Refusal::Outside) => Ok(Start::Outside(file)),
            node => node.map(Start::At),
        }
    }
    /// The path begins in a folder of the computer, so all of it is left.
    #[inline(always)]
    fn begin_outside(self, quiet: Option<Quiet>, me: Caller, file: FileId) -> Refusal {
        let area = me.area();
        if self.is_aside {
            return outside::begin(quiet, area, file, area.aside().part(0, self.bytes));
        }
        let text = area.path(Side::First);
        if self.bytes <= REGISTERS {
            self.path.put(text);
        }
        outside::begin(quiet, area, file, text.part(0, self.bytes))
    }
}
/// Where a path begins.
enum Start {
    At(Node),
    /// At a file in a folder of the computer that is open here.
    Outside(FileId),
}

/// Before a call has the lock, another thread can put something else at its descriptor. Then the call begins anew.
pub const ANOTHER_BY_NOW: Refusal = Refusal::Busy;
/// The same with the lock, for a file of another kind than the call has found before. A row of no kind at all would be there the next
/// time too, so the call must not begin anew for ever.
#[cold]
#[inline(never)]
pub fn changed(quiet: Quiet, file: &File) -> Refusal {
    file.open_kind(quiet);
    ANOTHER_BY_NOW
}

/// No path is empty, and none is too long.
#[inline(always)]
pub fn can_be_path(bytes: u32) -> Result<(), Errno> {
    match bytes {
        0 => Err(Errno::ENOENT),
        1..=LONGEST_PATH => Ok(()),
        _ => Err(Errno::ENAMETOOLONG),
    }
}
/// A whole call that finds files by their paths. What links on the way have said counts at its end.
#[inline(always)]
pub fn with_paths<T: Small>(
    caller: u32,
    make: impl FnOnce(&mut Outside, Caller) -> Result<T, Refusal>,
) -> Answer {
    let (me, mut outside) = begin(caller);
    let made = make(&mut outside, me);
    charge_links(&outside, me.area());
    made.into()
}

/// Where the fields are, or a negative answer.
#[unsafe(no_mangle)]
pub extern "C" fn stat_into(
    caller: u32,
    directory: i32,
    follow: i32,
    bytes: u32,
    a: v128,
    b: v128,
    c: v128,
    d: v128,
) -> Loaded {
    let (me, mut outside) = begin(caller);
    let given = Given::new(directory, follow != 0, bytes, Head64(a, b, c, d));
    stat(&mut outside, me, given).into()
}

/// `how` is made of the bits of `layout::open_how`.
#[unsafe(no_mangle)]
pub extern "C" fn open(
    caller: u32,
    directory: i32,
    flags: i32,
    how: i32,
    mode: i32,
    bytes: u32,
    a: v128,
    b: v128,
    c: v128,
    d: v128,
) -> Answer {
    let (me, mut outside) = begin(caller);
    let wanted = Wanted {
        flags,
        access: how & open_how::ACCESS,
        fd_flags: how >> open_how::FD_FLAGS_SHIFT,
        mode: mode as u32,
    };
    let given = Given::new(
        directory,
        how & open_how::FOLLOW != 0,
        bytes,
        Head64(a, b, c, d),
    );
    files::open(&mut outside, me, given, wanted).into()
}
/// The path of a call that JavaScript makes. It has no vectors to hand over, so all of the path is on the stage.
#[inline(always)]
pub fn staged_path(caller: u32) -> Head64 {
    Head64::at(owner_of(caller).area().staged(0))
}
/// The same for a call that JavaScript makes.
#[unsafe(no_mangle)]
pub extern "C" fn open_staged(caller: u32, flags: i32, how: i32, mode: i32, bytes: u32) -> Answer {
    let Head64(a, b, c, d) = staged_path(caller);
    open(caller, AT_CWD, flags, how, mode, bytes, a, b, c, d)
}

#[unsafe(no_mangle)]
pub extern "C" fn close(caller: u32, fd: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    files::close(&mut outside, me, fd).into()
}
#[unsafe(no_mangle)]
pub extern "C" fn dup(caller: u32, fd: i32, target: i32, exact: i32, cloexec: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    files::dup(&mut outside, me, fd, target, exact != 0, cloexec != 0).into()
}

// Signals that a call finds at its end

/// Whether the program has to do something before its call returns: run a signal handler, stop or leave. The part beside it asks
/// that at the end of every call, so no call here has to think of it.
///
/// So the first look has only plain loads. With atomic ones every short call took about a tenth longer in JavaScriptCore on x86. A
/// signal that comes in the same moment is found at the end of the next call, as if it had come a little later. A call that waits
/// looks again itself.
#[unsafe(no_mangle)]
pub extern "C" fn is_called(caller: u32) -> bool {
    let Caller {
        thread, process, ..
    } = Caller::of(caller);
    let waiting = thread.pending().get().and(process.shared().get());
    let has_signal = !waiting.without(thread.blocked().get()).is_empty();
    let seems_due =
        has_signal || thread.kill().get().is_some() || process.stopped().get().is_some();
    seems_due && is_due(thread)
}

/// Whether something is there that this mask does not hold back, for the thread or for its process.
#[inline(always)]
pub fn uncovers(me: Caller, mask: SignalSet) -> bool {
    let waiting = me.thread.pending().load().and(me.process.shared().load());
    has_to_stop(me) || !waiting.without(mask).is_empty()
}
/// The same for the mask that it has, looked at closely. A signal can also wait because the program is in the middle of something,
/// or for the next program, for which all threads are leaving.
/// It gets one row and not the whole `Caller`, which would need a stack here.
#[inline(never)]
fn is_due(thread: &'static Process) -> bool {
    let process = thread.home().get().row();
    must_stop(thread, process) || !handled_next(thread, process).is_empty()
}
/// The signals whose handlers are due, or will be when the process goes on after a stop.
#[inline(always)]
pub fn due(me: Caller) -> SignalSet {
    handled_next(me.thread, me.process)
}
#[inline(always)]
fn handled_next(thread: &Process, process: &Process) -> SignalSet {
    let waiting = thread.pending().load().and(process.shared().load());
    let caught = waiting.within(process.caught().get());
    let takes_some = thread.critical().is(0) && process.after().is(Job::None);
    if takes_some {
        caught.without(thread.blocked().get())
    } else {
        SignalSet::NONE
    }
}
#[inline(always)]
fn has_to_stop(me: Caller) -> bool {
    must_stop(me.thread, me.process)
}
#[inline(always)]
fn must_stop(thread: &Process, process: &Process) -> bool {
    thread.kill().load().is_some() || process.stopped().load().is_some()
}
