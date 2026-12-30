//! Names in `/proc`: what a directory has, what is above it, and where a link leads. `path.rs` asks this where a path comes here.
use super::{About, Subject, has_ended, shapes};
use crate::calls::Behind;
use crate::commands::{copy_path, steady};
use crate::outside;
use crate::path::Who;
use abi::Refusal;
use abi::layout::{Errno, FileType, ProcEntry, may, open_flag};
use ground::Cut;
use ground::bytes::Bytes;
use ground::ids::{Fd, FileId, HandleId, Node, ProcId, Slot};
use ground::lock::Quiet;
use ground::packed::Packed;
use ground::tables::area::Area;
use ground::tables::files::Descriptor;
use ground::tables::processes::{Pid, Uid};
use ground::tables::store::{Mode, OpenedBy};

/// The file with this name in a directory, if the process still has it.
#[inline(never)]
pub fn child(quiet: Quiet, directory: ProcId, name: &Bytes) -> Option<ProcId> {
    let parent = Subject::of(directory)?;
    if !parent.is_there(quiet) {
        return None;
    }
    let found = match number_in(name).unpack() {
        Some(number) => numbered(quiet, parent, number)?,
        None => parent.has(About::Entry(shapes::find(parent.entry(), name)?)),
    };
    found.file().filter(|_| found.is_there(quiet))
}
/// Up to nine digits without a zero in front.
#[inline(never)]
pub fn number_in(name: &Bytes) -> Packed<Option<u32>> {
    const MOST: u32 = 9;
    const TEN: u32 = 10;
    if name.len() > MOST || name.byte(0) == b'0' && name.len() > 1 {
        return Packed::new(None);
    }
    let mut number = 0;
    for place in 0..name.len() {
        let digit = name.byte(place).wrapping_sub(b'0') as u32;
        if digit >= TEN {
            return Packed::new(None);
        }
        number = number * TEN + digit;
    }
    Packed::new(Some(number))
}
/// A process, a thread or a descriptor.
#[inline(always)]
fn numbered(quiet: Quiet, parent: Subject, number: u32) -> Option<Subject> {
    match parent.entry() {
        ProcEntry::Top if number > 0 && number < ProcId::PIDS => {
            Some(Subject::process(Pid(number as i32)))
        }
        ProcEntry::Tasks => {
            let home = parent.home(quiet)?;
            let thread = parent.thread(Pid(number as i32), home);
            (thread.home(quiet)? == home).then_some(thread)
        }
        ProcEntry::Fds => {
            let fd = Fd::from_program(number as i32)?;
            open_as(parent.home(quiet)?, fd)?;
            Some(parent.has(About::Open(fd)))
        }
        _ => None,
    }
}
#[inline(always)]
pub fn open_as(home: Slot, fd: Fd) -> Option<FileId> {
    home.row().fds().at(fd.index()).get().map(Descriptor::file)
}

/// The directory above.
#[inline(never)]
pub fn above(quiet: Quiet, file: ProcId) -> Packed<Option<Node>> {
    Packed::new(Subject::of(file).and_then(|subject| subject.node_above(quiet)))
}

#[inline(always)]
pub fn is_directory(file: ProcId) -> bool {
    kind_is(file, FileType::Dir)
}
#[inline(always)]
pub fn is_link(file: ProcId) -> bool {
    kind_is(file, FileType::Link)
}
#[inline(always)]
fn kind_is(file: ProcId, wanted: FileType) -> bool {
    kind(file) == Some(wanted)
}
#[inline(never)]
pub fn kind(file: ProcId) -> Option<FileType> {
    Subject::of(file).and_then(|subject| shapes::mode_of(subject.entry()).kind())
}

/// Whether this user has all of `want`, which is of the bits in `layout::may`. A group counts for nothing here. Root has everything, but
/// as anywhere else it runs only what its mode lets somebody run. Here that is every directory, no file with a text, and most links.
#[inline(never)]
pub fn may(quiet: Quiet, uid: Uid, file: ProcId, want: i32) -> bool {
    const ANY_RUN: u32 = 0o111;
    let is_root = uid == Uid::ROOT;
    if is_root && want & may::SEARCH == 0 {
        return true;
    }
    let Some(subject) = Subject::of(file) else {
        return false;
    };
    let home = subject.home(quiet);
    let mode = mode_of(subject, home).bits();
    if is_root {
        return mode & ANY_RUN != 0;
    }
    let is_owner = home.is_some_and(|home| home.row().uid().is(uid));
    allowed(mode, is_owner) & want == want
}
#[inline(always)]
fn allowed(bits: u32, is_owner: bool) -> i32 {
    const OWNER: u32 = 6;
    (if is_owner { bits >> OWNER } else { bits }) as i32
}
/// `access`, with bits as `layout::may` has them.
#[inline(always)]
pub fn may_use(quiet: Quiet, uid: Uid, file: ProcId, wanted: i32) -> Result<(), Errno> {
    const ANY: i32 = may::READ | may::WRITE | may::SEARCH;
    if may(quiet, uid, file, wanted & ANY) {
        Ok(())
    } else {
        Err(Errno::EACCES)
    }
}
/// `utimensat`. All files here are computed, so none keeps other times. For a link its owner hears no error, as on Linux, and whoever
/// may write it can give it the present time. Linux lets the owner of any other file set them too, such as those of `status`. Here
/// that is EPERM.
#[inline(always)]
pub fn may_give_times(quiet: Quiet, uid: Uid, file: ProcId, are_now: bool) -> Result<(), Errno> {
    if !is_link(file) {
        return Err(Errno::EPERM);
    }
    let home = Subject::of(file).and_then(|subject| subject.home(quiet));
    // Root owns `/proc/self`. Nobody knows here whose the link of a process was that is gone.
    let is_owner = home.is_some_and(|home| home.row().uid().is(uid));
    if uid == Uid::ROOT || is_owner {
        return Ok(());
    }
    if !are_now {
        return Err(Errno::EPERM);
    }
    if may(quiet, uid, file, may::WRITE) {
        Ok(())
    } else {
        Err(Errno::EACCES)
    }
}
/// Whether a file can be opened with these flags, which are of the bits in `layout::open_flag`.
#[inline(never)]
pub fn may_open(quiet: Quiet, uid: Uid, file: ProcId, flags: i32) -> Result<(), Errno> {
    const OWNER_WRITES: u32 = 0o200;
    let has = |flag: i32| flags & flag != 0;
    let is_directory = is_directory(file);
    // Also for a link that nobody follows, before that counts.
    if !is_directory && has(open_flag::DIRECTORY) {
        return Err(Errno::ENOTDIR);
    }
    if is_link(file) && !has(open_flag::PATH) {
        return Err(Errno::ELOOP);
    }
    if has(open_flag::PATH) {
        return Ok(());
    }
    let writes = has(open_flag::WRITE | open_flag::TRUNC);
    if is_directory && writes {
        return Err(Errno::EISDIR);
    }
    // Not even root can change what is computed.
    let can_change = Subject::of(file)
        .is_some_and(|subject| shapes::mode_of(subject.entry()).bits() & OWNER_WRITES != 0);
    if writes && !can_change {
        return Err(Errno::EACCES);
    }
    let want = if writes { may::WRITE } else { may::READ };
    if may(quiet, uid, file, want) {
        Ok(())
    } else {
        Err(Errno::EACCES)
    }
}
/// Whether this is a directory that this user may go through. As on Linux not even root goes through that of a process which is
/// gone, or through that of its threads, and everybody through any other of these.
#[inline(never)]
pub fn may_search(quiet: Quiet, uid: Uid, directory: ProcId) -> Result<(), Errno> {
    if !is_directory(directory) {
        return Err(Errno::ENOTDIR);
    }
    let subject = Subject::of(directory).ok_or(Errno::ENOENT)?;
    if let About::Entry(ProcEntry::Process | ProcEntry::Tasks) = subject.about {
        return if subject.is_there(quiet) {
            Ok(())
        } else {
            Err(Errno::ESRCH)
        };
    }
    if may(quiet, uid, directory, may::SEARCH) {
        Ok(())
    } else {
        Err(Errno::EACCES)
    }
}
/// Linux proc_fd_permission allows a process through the write check on its own fd
/// directory. The operation still has to check the entry type and whether proc supports it.
#[inline(never)]
pub fn may_change_names(quiet: Quiet, parent: ProcId, looks: Slot) -> Result<(), Errno> {
    let uid = looks.row().uid().get();
    let directory = Subject::of(parent).ok_or(Errno::ENOENT)?;
    match directory.entry() {
        ProcEntry::Fds if uid == Uid::ROOT || directory.home(quiet) == Some(looks) => Ok(()),
        ProcEntry::Process | ProcEntry::Task => Err(Errno::EPERM),
        _ if uid != Uid::ROOT => Err(Errno::EACCES),
        _ => Err(Errno::EPERM),
    }
}

/// A rename in proc can succeed only when both names already refer to the same entry.
/// Keep this decision separate from the stored rename so both builds stay stackless.
#[inline(never)]
pub fn rename(
    quiet: Quiet,
    from: ProcId,
    source: ProcId,
    to: ProcId,
    target: ProcId,
    has_slash: bool,
    looks: Slot,
) -> Result<(), Errno> {
    if is_within(quiet, to, source) {
        return Err(Errno::EINVAL);
    }
    if is_within(quiet, from, target) {
        return Err(Errno::ENOTEMPTY);
    }
    if has_slash && !is_directory(source) {
        return Err(Errno::ENOTDIR);
    }
    if source == target {
        return Ok(());
    }
    may_change_names(quiet, from, looks)?;
    may_change_names(quiet, to, looks)?;
    Err(Errno::EPERM)
}

/// Walk the computed parents, including a thread's path through its task directory.
/// The fixed proc hierarchy bounds the walk, regardless of the input path.
#[inline(never)]
fn is_within(quiet: Quiet, parent: ProcId, ancestor: ProcId) -> bool {
    let Some(mut at) = Subject::of(parent) else {
        return false;
    };
    for _ in 0..shapes::depth_of(at.entry()) {
        if at.file() == Some(ancestor) {
            return true;
        }
        let Some(above) = at.directory(quiet) else {
            return false;
        };
        at = above;
    }
    false
}
/// The link of a descriptor says what that may do. `home` is the process that it is about.
#[inline(always)]
pub fn mode_of(subject: Subject, home: Option<Slot>) -> Mode {
    let About::Open(fd) = subject.about else {
        return shapes::mode_of(subject.entry());
    };
    let Some(file) = home.and_then(|home| open_as(home, fd)) else {
        // Linux still tells the mode that it had. Nobody has noted that here.
        return Mode::new(FileType::Link, 0o100);
    };
    let flags = file.row().flags().get();
    let only_if = |is_so: bool, bits: u32| if is_so { bits } else { 0 };
    // Nothing of these is left for one of `O_PATH`.
    let bits = only_if(flags.may_read(), 0o500) | only_if(flags.may_write(), 0o300);
    Mode::new(FileType::Link, bits)
}

// Links

/// Where a link leads.
#[derive(Clone, Copy)]
pub enum Lead {
    /// To this file. It can be another link, when the descriptor is open on that link itself.
    To(Node),
    /// To what is open and has no name, such as a pipe.
    Open(FileId),
    /// To what the path says that `copy_exe` copies.
    Path,
    /// To a file in a folder of the computer, which is open here.
    Outside(FileId),
}
/// `looks` is the process that asks, and `who` its user. Where the links of a process lead is only for its owner.
#[inline(never)]
pub fn lead(
    quiet: Quiet,
    area: &Area,
    who: Who,
    looks: Slot,
    link: ProcId,
) -> Packed<Result<Lead, Refusal>> {
    Packed::new(find_lead(quiet, area, who, looks, link))
}
#[inline(always)]
fn find_lead(
    quiet: Quiet,
    area: &Area,
    who: Who,
    looks: Slot,
    link: ProcId,
) -> Result<Lead, Refusal> {
    let subject = Subject::of(link).ok_or(Errno::ENOENT)?;
    if subject.about == About::Entry(ProcEntry::Own) {
        return Ok(Lead::To(Node::Computed(own(looks)?)));
    }
    let home = subject.home(quiet).ok_or(Errno::ENOENT)?;
    if !may_look(who, home) {
        return Err(Errno::EACCES.into());
    }
    let open = match subject.about {
        About::Entry(ProcEntry::Exe) => {
            let runs_one = steady(area, home, |command| !command.path().is_empty());
            return if runs_one {
                Ok(Lead::Path)
            } else {
                Err(Errno::ENOENT.into())
            };
        }
        About::Entry(ProcEntry::Root) => return Ok(Lead::To(Node::ROOT)),
        About::Entry(ProcEntry::Cwd) => home.row().cwd().get(),
        About::Entry(_) => None,
        About::Open(fd) => open_as(home, fd),
    };
    let file = open.ok_or(Errno::ENOENT)?;
    if outside::is_there(file) {
        return Ok(Lead::Outside(file));
    }
    match (node_of(quiet, file), subject.about) {
        (Some(node), _) => Ok(Lead::To(node)),
        (None, About::Open(_)) => Ok(Lead::Open(file)),
        (None, About::Entry(_)) => Err(Errno::ENOENT.into()),
    }
}
/// Whether this is `/proc/self`, the only link that says something else to everybody.
#[inline(always)]
pub fn is_own(link: ProcId) -> bool {
    Subject::of(link).is_some_and(|subject| subject.about == About::Entry(ProcEntry::Own))
}
/// The directory of the process that asks.
#[inline(always)]
fn own(looks: Slot) -> Result<ProcId, Errno> {
    let own = Subject::process(looks.row().pid().get());
    own.file().ok_or(Errno::ENOENT)
}
/// As on Linux, where the rules of `ptrace` say this: the group has to be the same too. Root may look everywhere.
#[inline(always)]
pub fn may_look(who: Who, home: Slot) -> bool {
    let row = home.row();
    who.uid == Uid::ROOT || row.uid().is(who.uid) && row.gid().is(who.gid)
}
/// The file of the store or of `/proc` behind an open file. For one in a folder of the computer see `outside::is_there`.
#[inline(always)]
pub fn node_of(quiet: Quiet, file: FileId) -> Option<Node> {
    handle_of(quiet, file).map(|handle| handle.open_node(quiet))
}
/// By which name the file was opened that a link of `/proc` leads to.
#[inline(never)]
pub fn opened_by(quiet: Quiet, link: ProcId) -> OpenedBy {
    open_file(quiet, link).map_or(OpenedBy::UNKNOWN, |file| name_of(quiet, file))
}
/// The open file that a link is about.
#[inline(always)]
fn open_file(quiet: Quiet, link: ProcId) -> Option<FileId> {
    let subject = Subject::of(link)?;
    match subject.about {
        About::Open(fd) => open_as(subject.home(quiet)?, fd),
        About::Entry(_) => None,
    }
}
/// By which name an open file was opened. A directory has only one.
#[inline(always)]
pub fn name_of(quiet: Quiet, file: FileId) -> OpenedBy {
    let Some(handle) = handle_of(quiet, file).map(HandleId::row) else {
        return OpenedBy::UNKNOWN;
    };
    match handle.node().get() {
        Some(Node::Stored(inode)) if !inode.row().mode().get().is(FileType::Dir) => {
            handle.opened_by().get()
        }
        _ => OpenedBy::UNKNOWN,
    }
}
/// What a descriptor has open, or nothing for what has no name.
#[inline(always)]
fn handle_of(quiet: Quiet, file: FileId) -> Option<HandleId> {
    let row = file.row();
    match Behind::of(row.kind().get()) {
        Behind::Store => Some(row.open_handle(quiet)),
        // Its bytes are in a pipe, and it has a name all the same.
        Behind::Fifo => Some(row.fifo_name(quiet)),
        Behind::Elsewhere => row.broken(ground::Place::InvalidOpenFileKind),
        Behind::Pipe(_)
        | Behind::Terminal
        | Behind::Tty
        | Behind::Master
        | Behind::Event
        | Behind::Timer
        | Behind::Signals
        | Behind::Epoll
        | Behind::Socket
        | Behind::Watching
        | Behind::Process
        | Behind::Folder => None,
    }
}
/// Puts the path of the program that a process runs at the start of `to`. How long it is, or 0 when that runs none.
#[inline(always)]
pub fn copy_exe(quiet: Quiet, area: &Area, link: ProcId, to: &Bytes) -> u32 {
    let home = Subject::of(link).and_then(|subject| subject.home(quiet));
    home.map_or(0, |home| copy_path(area, home, to))
}

/// What `stat` tells about how many there are: names in the directory of descriptors, and links to a file.
#[inline(always)]
pub fn size_of(subject: Subject, home: Option<Slot>) -> Result<u32, Errno> {
    /// As on Linux, where nobody counts how long the text is.
    const LINK_BYTES: u32 = 64;
    match subject.about {
        About::Open(_) => Ok(LINK_BYTES),
        About::Entry(ProcEntry::Fds) => {
            let home = home.ok_or(Errno::ENOENT)?;
            Ok(if has_ended(home) { 0 } else { open_files(home) })
        }
        About::Entry(_) => Ok(0),
    }
}
#[inline(never)]
fn open_files(home: Slot) -> u32 {
    let row = home.row();
    let high = row.fd_high().get().min(Fd::MOST);
    (0..high).fold(0, |count, fd| count + !row.fds().at(fd).is(None) as u32)
}
