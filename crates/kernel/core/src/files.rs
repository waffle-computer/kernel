//! Open files: `open`, `dup` and `close`. Opening a file may first need its contents, except for `O_PATH`, `O_TRUNC`
//! and programs read directly from the system image.
use crate::asks;
use crate::calls::{Caller, Given, is_stored};
use crate::create::{Maker, NewFile};
use crate::ends::put_descriptor;
use crate::fifos;
use crate::held::{hold_always, make_way};
use crate::leaf::{Last, Leaf, entry_of};
use crate::mappings::access as mapped;
use crate::names::is_any_dying;
use crate::notices::{is_told_of_end, tell_opened};
use crate::path::*;
use crate::proc;
use crate::reopen::reopen;
use crate::room::{before_reuse, with_room};
use crate::sockets::unix_socket;
use crate::stat::Question;
use crate::terminals::{self, TerminalName};
use abi::layout::{
    Device, Errno, FileKind, FileType, Wants, access, fd_flag, kept_rows, may, open,
    open_flag as flag, store,
};
use abi::{Numbered, Opened, Refusal, makes_directory};
use ground::Cut;
use ground::change::commit_hot;
use ground::edit::Edit;
use ground::free::{Free, Fresh};
use ground::host;
use ground::ids::{Fd, FileId, HandleId, InodeId, Node, Owner, ProcId, ProgramId};
use ground::lock::{self, Locked, Outside, Quiet};
use ground::tables::area::Side;
use ground::tables::files::{Descriptor, File, FileFlags};
use ground::tables::global;
use ground::tables::processes::Process;
use ground::tables::sockets::Network;
use ground::tables::store::{Handle, HandleOwner, Inode, OpenedBy, head};
use ground::undo::{Marked, Notes};
use ground::word::Named;

/// What a program asks for.
#[derive(Clone, Copy)]
pub struct Wanted {
    /// Preview 1's, with the bits that Waffle's libc adds.
    pub flags: i32,
    /// Of the bits in `layout::access`.
    pub access: i32,
    /// Of the bits in `layout::fd_flag`.
    pub fd_flags: i32,
    pub mode: u32,
}
impl Wanted {
    /// `O_PATH` opens a name: it makes, empties and reads nothing, whatever else is asked, as on Linux.
    #[inline(always)]
    fn sane(self) -> Result<Wanted, Errno> {
        const WITH_PATH: i32 = flag::PATH | flag::DIRECTORY | open::CLOEXEC;
        if self.has(flag::PATH) {
            return Ok(Wanted {
                flags: self.flags & WITH_PATH,
                access: 0,
                fd_flags: 0,
                ..self
            });
        }
        if makes_directory(self.flags) {
            return Err(Errno::EINVAL);
        }
        Ok(self)
    }
    #[inline(always)]
    fn has(self, flag: i32) -> bool {
        self.flags & flag != 0
    }
    #[inline(always)]
    fn reads(self) -> bool {
        self.access & access::READ != 0
    }
    #[inline(always)]
    fn writes(self) -> bool {
        self.access & access::WRITE != 0
    }
    /// What of a file's permissions it takes.
    #[inline(always)]
    fn permission(self) -> i32 {
        let read = if self.reads() { may::READ } else { 0 };
        let write = if self.writes() || self.has(flag::TRUNC) {
            may::WRITE
        } else {
            0
        };
        read | write
    }
    /// The store's flags, as its handle keeps them.
    #[inline(always)]
    fn for_store(self, follow: bool) -> i32 {
        const FOR_STORE: i32 =
            flag::CREAT | flag::DIRECTORY | flag::EXCL | flag::TRUNC | flag::PATH;
        let only_if = |is_so: bool, flag: i32| if is_so { flag } else { 0 };
        self.flags & FOR_STORE
            | only_if(self.reads(), flag::READ)
            | only_if(self.writes(), flag::WRITE)
            | only_if(self.fd_flags & fd_flag::APPEND != 0, flag::APPEND)
            | only_if(!follow, flag::NOFOLLOW)
    }
}

// Opening

#[inline(always)]
pub fn open(
    outside: &mut Outside,
    me: Caller,
    given: Given,
    wanted: Wanted,
) -> Result<Opened, Refusal> {
    mapped::begin_step(me.area());
    let wanted = wanted.sane()?;
    let ms = if wanted.has(flag::CREAT | flag::TRUNC) {
        host::now(outside)
    } else {
        0.0
    };
    let is_used_up = given.is_used_up(me);
    let opened = with_room::<true, _, _>(outside, me.worker, |edit| {
        if is_used_up {
            before_reuse(edit)?;
        }
        let question = given.by(edit.quiet(), me)?;
        let opening = Opening::plan(edit, me, question, wanted)?;
        let is_path_only = wanted.has(flag::PATH);
        let flags = FileFlags::new(wanted.fd_flags, wanted.access, is_path_only);
        let (closes, takes) = (wanted.has(open::CLOEXEC), !wanted.has(open::NOCTTY));
        let fd = match opening.way {
            Way::Whole | Way::Half | Way::InImage(_) => {
                return opening.make(edit, me, question, wanted, ms);
            }
            Way::Terminal(name) => {
                terminals::open_named(*edit, me.number(), name, flags, closes, takes).unpack()?
            }
        };
        Ok(Opened::At(fd.index()))
    });
    charge_links(outside, me.area());
    opened
}
/// What an `open` takes.
#[derive(Clone, Copy)]
struct Opening {
    fd: Fd,
    file: Fresh<FileId>,
    handle: Free<HandleId>,
    target: Target,
    way: Way,
}
/// How a file opens.
#[derive(Clone, Copy)]
enum Way {
    Whole,
    /// It is a program of the system image, and is read there.
    InImage(ProgramId),
    /// A FIFO waits for its other end, and has no descriptor before that.
    Half,
    /// A terminal has rows of its own, and needs none of the store.
    Terminal(TerminalName),
}
#[derive(Clone, Copy)]
enum Target {
    There(InodeId, OpenedBy),
    /// A file of `/proc`.
    Computed(ProcId),
    /// What is open already and has no name.
    Nameless(FileId),
    New(NewFile),
}
impl From<Goal> for Target {
    #[inline(always)]
    fn from(goal: Goal) -> Target {
        match goal.ending() {
            Ending::File(Node::Stored(inode)) => Target::There(inode, goal.name()),
            Ending::File(Node::Computed(file)) => Target::Computed(file),
            Ending::Nameless(Nameless { file, .. }) => Target::Nameless(file),
        }
    }
}
impl Opening {
    #[inline(always)]
    fn plan(
        edit: Edit,
        me: Caller,
        question: Question,
        wanted: Wanted,
    ) -> Result<Opening, Refusal> {
        let quiet = edit.quiet();
        // A full table is told before a wrong path.
        let fd = free_descriptor(quiet, me, 0).ok_or(Errno::EMFILE)?;
        let file = free_file(quiet, me).ok_or(Errno::ENFILE)?;
        let handle = Free::find(quiet).ok_or(Errno::ENFILE)?;
        let target = if wanted.has(flag::CREAT) {
            find_or_plan(edit, question, wanted)?
        } else {
            find_goal(quiet, question)?.into()
        };
        let way = match target {
            Target::There(inode, _) => way_into(me, question.who, inode, wanted)?,
            Target::Computed(file) => {
                proc::may_open(quiet, question.who.uid, file, wanted.for_store(true))?;
                Way::Whole
            }
            Target::Nameless(_) if wanted.has(flag::DIRECTORY) => {
                return Err(Errno::ENOTDIR.into());
            }
            Target::Nameless(_) => Way::Whole,
            // Whoever makes a file has it open as asked, whatever its mode says.
            Target::New(_) => Way::Whole,
        };
        Ok(Opening {
            fd,
            file,
            handle,
            target,
            way,
        })
    }
    #[inline(always)]
    fn make(
        self,
        edit: Edit,
        me: Caller,
        question: Question,
        wanted: Wanted,
        ms: f64,
    ) -> Result<Opened, Refusal> {
        let Opening {
            fd,
            file,
            handle,
            target,
            way,
        } = self;
        let flags = FileFlags::new(wanted.fd_flags, wanted.access, wanted.has(flag::PATH));
        let closes = wanted.has(open::CLOEXEC);
        let mut left = 0;
        let mut is_emptied = false;
        let (inode, name) = match target {
            Target::There(inode, name) => {
                // An empty one is written anew too: programs look at its time.
                if wanted.has(flag::TRUNC) && inode.row().mode().get().is(FileType::File) {
                    is_emptied = true;
                    left = u32::from(mapped::empty(edit, me, inode, ms)?);
                    // The rest takes steps of its own, as for a file that is mapped over several parts. The page may not wait between them,
                    // and makes the whole call again instead. Each time that would leave a descriptor. It can open such a file without
                    // this, and then `truncate` it.
                    if left != 0 && me.worker == Owner::PAGE {
                        return Err(Errno::EFBIG.into());
                    }
                }
                (inode, name)
            }
            Target::New(new) => {
                question.area.has_made().put(true);
                // Also the bits for the user, the group and the names in a directory, as on Linux.
                let all = store::PERMISSIONS as u32;
                let permissions = wanted.mode & all & !me.process.umask().get();
                let made = new.make(
                    edit,
                    Maker {
                        kind: FileType::File,
                        who: question.who,
                        permissions,
                        aux: 0,
                        ms,
                    },
                );
                (made.id(), new.name().into())
            }
            Target::Computed(node) => {
                let kept = wanted.for_store(question.follow);
                let node = Node::Computed(node);
                open_known(edit, me.process, fd, file, node, kept, flags, closes)?;
                return Ok(Opened::At(fd.index()));
            }
            Target::Nameless(from) => {
                let (rights, takes) = (wanted.permission(), !wanted.has(open::NOCTTY));
                let new = reopen(*edit, me.number(), from, rights, flags, closes, takes);
                return Ok(Opened::At(new.unpack()?.index()));
            }
        };
        let (row, to, behind) = (inode.row(), file.id(), handle.id.row());
        let kind = row.mode().get().kind();
        let (aux, name) = match (way, kind) {
            (Way::InImage(program), _) => (program.word(), name),
            // For `O_PATH` its contents may be elsewhere still. What stands for them is not for the open file.
            (_, Some(FileType::File)) => (0, name),
            (_, Some(FileType::Dir)) => (0, OpenedBy::UNKNOWN),
            _ => (row.aux().get(), name),
        };
        let kind = match way {
            Way::InImage(_) => FileKind::Image,
            Way::Whole | Way::Half | Way::Terminal(_) => kind_of(kind),
        };
        let mut notes = edit.notes();
        let taking = handle.note(&mut notes);
        let opened = notes.note_hot(behind.node());
        let opens = notes.note_hot(row.opens());
        let file_kind = notes.note_hot(to.row().kind());
        let descriptor = notes.note_hot(me.place(fd));
        let high = notes.note_hot(me.process.fd_high());
        let marked = notes.mark();
        taking.take(marked);
        fill(
            marked,
            file,
            handle,
            name,
            flags,
            wanted.for_store(question.follow),
            aux,
        );
        marked.put(opened, Some(Node::Stored(inode)));
        marked.put(opens, opens.get() + 1);
        marked.put(file_kind, kind);
        // That a long one is empty is told with the last step.
        tell_opened(*edit, handle.id, inode, is_emptied && left == 0);
        if fd.index() >= high.get() {
            marked.put(high, fd.index() + 1);
        }
        if matches!(way, Way::Half) {
            fifos::attach(*edit, me.process, to)?;
            make_way(*edit, me);
            edit.set(me.thread.uses(), Some(to));
            edit.fill(global::file_hint(), to.next());
            return Ok(Opened::Half {
                closes_with_exec: closes,
            });
        }
        marked.put(descriptor, Some(Descriptor::new(to, closes)));
        marked.fill(global::file_hint(), to.next());
        let fd = fd.index();
        if left == 0 {
            return Ok(Opened::At(fd));
        }
        make_way(*edit, me);
        hold_always(*edit, me.thread, to);
        Ok(Opened::TooLong(fd))
    }
}
/// What is in the rows of an open file from the start, but for what it is.
#[inline(always)]
pub fn fill(
    marked: Marked,
    file: Fresh<FileId>,
    handle: Free<HandleId>,
    name: OpenedBy,
    flags: FileFlags,
    kept: i32,
    aux: i32,
) {
    let owner = HandleOwner::File(file.id());
    fill_handle(marked, handle.fresh(), name, kept, owner);
    marked.fill(file.field(File::refs), 1);
    marked.fill(file.field(File::flags), flags);
    marked.fill(file.field(File::handle), Some(handle.id));
    marked.fill(file.field(File::aux), aux);
    marked.fill(file.field(File::mark), 0);
}
/// Opens what isn't found by a path of the store: a file of `/proc`, or one that the page keeps by its row. The free handle has no room
/// in a register, so this finds it once more.
#[inline(never)]
#[expect(clippy::too_many_arguments, reason = "each of them is one register")]
pub fn open_known(
    edit: Edit,
    process: &'static Process,
    fd: Fd,
    file: Fresh<FileId>,
    node: Node,
    kept: i32,
    flags: FileFlags,
    closes_with_exec: bool,
) -> Result<(), Errno> {
    const NO_DEVICE: i32 = 0;
    let handle = Free::<HandleId>::find(edit.quiet()).ok_or(Errno::ENFILE)?;
    let to = file.id();
    let kind = match node {
        Node::Computed(file) if proc::is_directory(file) => FileKind::Directory,
        Node::Computed(_) => FileKind::Computed,
        Node::Stored(_) => FileKind::Regular,
    };
    let mut notes = edit.notes();
    let taking = handle.note(&mut notes);
    let opened = notes.note(handle.id.row().node());
    let opens = match node {
        Node::Stored(inode) => Some(notes.note(inode.row().opens())),
        Node::Computed(_) => None,
    };
    let file_kind = notes.note(to.row().kind());
    let descriptor = notes.note(process.fds().at(fd.index()));
    let high = notes.note(process.fd_high());
    let marked = notes.mark();
    taking.take(marked);
    let name = OpenedBy::UNKNOWN;
    fill(marked, file, handle, name, flags, kept, NO_DEVICE);
    marked.put(opened, Some(node));
    if let Some(opens) = opens {
        marked.put(opens, opens.get() + 1);
    }
    marked.put(file_kind, kind);
    marked.put(descriptor, Some(Descriptor::new(to, closes_with_exec)));
    if fd.index() >= high.get() {
        marked.put(high, fd.index() + 1);
    }
    marked.fill(global::file_hint(), to.next());
    Ok(())
}
/// The page keeps this file, which it knows by its row, as if it had opened its name with `O_PATH`.
#[inline(always)]
pub fn open_row(edit: Edit, me: Caller, inode: InodeId) -> Result<Fd, Errno> {
    let quiet = edit.quiet();
    let fd = free_descriptor(quiet, me, 0).ok_or(Errno::EMFILE)?;
    let file = free_file(quiet, me).ok_or(Errno::ENFILE)?;
    let flags = FileFlags::new(0, 0, true);
    let node = Node::Stored(inode);
    open_known(edit, me.process, fd, file, node, flag::PATH, flags, false)?;
    Ok(fd)
}
/// What every handle leads to, also those of the page and of the Workers.
#[inline(always)]
pub fn open_nodes(_: Quiet) -> impl Iterator<Item = Node> {
    HandleId::open().filter_map(|handle| handle.row().node().get())
}
/// What a new handle says, but for its file.
#[inline(always)]
pub fn fill_handle(
    marked: Marked,
    new: Fresh<HandleId>,
    name: OpenedBy,
    flags: i32,
    owner: HandleOwner,
) {
    marked.fill(new.field(Handle::flags), flags);
    marked.fill(new.field(Handle::owner), owner);
    marked.fill(new.field(Handle::flock), 0);
    marked.fill(new.field(Handle::opened_by), name);
    marked.fill(new.field(Handle::position), 0.0);
}
/// How a file opens, if that can be as asked.
#[inline(always)]
fn way_into(me: Caller, who: Who, inode: InodeId, wanted: Wanted) -> Result<Way, Refusal> {
    let row = inode.row();
    let mode = row.mode().get();
    let kind = mode.kind();
    let is_directory = kind == Some(FileType::Dir);
    let only_name = wanted.has(flag::PATH);
    let changes = !only_name && (wanted.writes() || wanted.has(flag::TRUNC));
    if !is_directory && wanted.has(flag::DIRECTORY) {
        return Err(Errno::ENOTDIR.into());
    }
    if kind == Some(FileType::Link) && !only_name {
        return Err(Errno::ELOOP.into());
    }
    if is_directory && changes {
        return Err(Errno::EISDIR.into());
    }
    if !only_name && !who.may(row, mode, wanted.permission()) {
        return Err(Errno::EACCES.into());
    }
    // Whoever wants to talk to a socket connects to it.
    if kind == Some(FileType::Socket) && !only_name {
        return Err(Errno::ENXIO.into());
    }
    // The page makes its file calls one after another, so all of them would wait for the other end. Without waiting, whoever waits
    // there would take the page for that end.
    if kind == Some(FileType::Fifo) && !only_name && me.worker == Owner::PAGE {
        return Err(Errno::ENXIO.into());
    }
    match kind {
        // A link or socket can only have reached here with O_PATH.
        Some(FileType::Dir | FileType::Link | FileType::Socket) => Ok(Way::Whole),
        Some(FileType::Char) => way_to_device(who, row, wanted),
        Some(FileType::File) if row.aux().is(0) => Ok(Way::Whole),
        Some(FileType::File) if only_name || wanted.has(flag::TRUNC) => Ok(Way::Whole),
        Some(FileType::File) => way_to_contents(me, inode, wanted),
        Some(FileType::Fifo) => Ok(if only_name { Way::Whole } else { Way::Half }),
        Some(FileType::Unknown) | None => Err(Errno::EINVAL.into()),
    }
}
/// Its contents are in the system image, or still with the page. The page opens it at once: it looks what there is and brings it itself,
/// and no read or write goes to contents that are elsewhere.
#[inline(always)]
fn way_to_contents(me: Caller, inode: InodeId, wanted: Wanted) -> Result<Way, Refusal> {
    if me.worker == Owner::PAGE {
        return Ok(Way::Whole);
    }
    let what = if wanted.writes() {
        Wants::ToChange
    } else {
        Wants::ToRead
    };
    asks::contents(me.area(), inode, what)
        .unpack()
        .map(Way::InImage)
}
/// Most devices are nothing but their number.
#[inline(always)]
fn way_to_device(who: Who, row: &Inode, wanted: Wanted) -> Result<Way, Refusal> {
    // A name needs no driver, but a terminal still has to be there.
    if wanted.has(flag::PATH) {
        terminals::may_use(who, row, 0).unpack()?;
        return Ok(Way::Whole);
    }
    let number = row.aux().get();
    if let Some(Device::Null | Device::Zero | Device::Full | Device::Random | Device::Urandom) =
        abi::Numbered::from_number(number)
    {
        return Ok(Way::Whole);
    }
    let name = TerminalName::of(number).ok_or(Errno::ENXIO)?;
    terminals::may_use(who, row, wanted.permission()).unpack()?;
    Ok(Way::Terminal(name))
}
#[inline(always)]
fn kind_of(kind: Option<FileType>) -> FileKind {
    match kind {
        Some(FileType::Dir) => FileKind::Directory,
        Some(FileType::Char) => FileKind::Device,
        // `way_into` lets no other through, but for `O_PATH`, which needs only the name, and a FIFO, which `attach` makes one.
        Some(
            FileType::File | FileType::Link | FileType::Fifo | FileType::Socket | FileType::Unknown,
        )
        | None => FileKind::Regular,
    }
}

// Finding

/// Under the lock no name changes, so what is remembered needs one look.
#[inline(always)]
pub fn find_goal(quiet: Quiet, question: Question) -> Result<Goal, Refusal> {
    if let Some(known) = question.known() {
        return known.map_err(Refusal::from);
    }
    question.lay_out();
    question.walk(quiet, question.follow)
}
/// For `O_CREAT`. A link as the last name leads on to where the file is or shall be.
#[inline(always)]
fn find_or_plan(edit: Edit, question: Question, wanted: Wanted) -> Result<Target, Refusal> {
    let known = question.known().filter(|_| !wanted.has(flag::EXCL));
    if let Some(Ok(goal)) = known.filter(is_no_directory) {
        return Ok(goal.into());
    }
    question.lay_out();
    let mut at = question;
    loop {
        let links = at.area.links().get();
        let leaf = Leaf::of(edit.quiet(), at)?;
        let name = match leaf.last {
            Last::Name(name) if !leaf.has_slash => name,
            // A slash at the end asks for a directory, and this makes files.
            Last::Name(_) => return Err(Errno::EISDIR.into()),
            Last::Nothing | Last::Here | Last::Above if wanted.has(flag::EXCL) => {
                return Err(Errno::EEXIST.into());
            }
            Last::Nothing | Last::Here | Last::Above => return Err(Errno::EISDIR.into()),
        };
        let Node::Stored(parent) = leaf.parent else {
            // This follows the path once more, and its links count once.
            at.area.links().put(links);
            let there = open_there(edit.quiet(), at, wanted)?;
            return Ok(there.into());
        };
        let Some(entry) = entry_of(edit, parent, name)? else {
            let new = NewFile::plan(edit, at.who, parent, name, 0)?;
            return Ok(Target::New(new));
        };
        if wanted.has(flag::EXCL) {
            return Err(Errno::EEXIST.into());
        }
        let inode = crate::leaf::child_of(entry);
        let mode = inode.row().mode().get();
        if mode.is(FileType::Dir) {
            return Err(Errno::EISDIR.into());
        }
        if !mode.is(FileType::Link) || !at.follow {
            return Ok(Target::There(inode, entry.into()));
        }
        count_link(at.area)?;
        at.bytes = size_of_link(inode).ok_or(Errno::ENOENT)?;
        // The link takes the place of the path. A host may have put that there once for all tries, also a short one.
        before_reuse(edit)?;
        lay_out_link(at.area, inode, at.bytes, at.area.path(Side::First));
        at.start = if at.area.path(Side::First).byte(0) == SLASH {
            Node::ROOT
        } else {
            leaf.parent
        };
    }
}
/// `O_CREAT` where nothing can be made. The path has no slash at its end.
#[inline(always)]
fn open_there(quiet: Quiet, question: Question, wanted: Wanted) -> Result<Goal, Refusal> {
    let is_new = wanted.has(flag::EXCL);
    let follow = question.follow && !is_new;
    let found = question.walk(quiet, follow)?;
    if is_new {
        return Err(Errno::EEXIST.into());
    }
    Ok(found)
}
/// `O_CREAT` opens no directory, and says so after a look at the name.
#[inline(always)]
fn is_no_directory(known: &Result<Goal, Errno>) -> bool {
    known.is_ok_and(|goal| match goal.ending() {
        Ending::File(Node::Stored(inode)) => !inode.row().mode().get().is(FileType::Dir),
        Ending::File(Node::Computed(_)) | Ending::Nameless(_) => false,
    })
}
// Rows and descriptors

/// A free row for an open file. The last ones are for the page, and TypeScript gives those out.
#[inline(always)]
pub fn free_file(quiet: Quiet, me: Caller) -> Option<Fresh<FileId>> {
    let kept = if me.process.is_page().get() {
        0
    } else {
        kept_rows::FILES as u32
    };
    let end = FileId::MOST - kept;
    let first = global::file_hint().get().index();
    let if_free = |file: FileId| Fresh::of(quiet, file);
    let behind = (first..end).map(FileId::at).find_map(if_free);
    behind.or_else(|| FileId::first(first.min(end)).find_map(if_free))
}
/// How many descriptors the process may have.
#[inline(always)]
pub fn fd_limit(me: Caller) -> u32 {
    me.process
        .file_limit()
        .get()
        .map_or(Fd::MOST, |limit| limit.min(Fd::MOST))
}
/// The first free descriptor from `from` on.
#[inline(always)]
pub fn free_descriptor(_: Quiet, me: Caller, from: u32) -> Option<Fd> {
    (from..fd_limit(me))
        .map(Fd::at)
        .find(|&fd| me.place(fd).is(None))
}

/// An open file that nobody has yet. `open_on` puts in what it is open on, such as a pipe, and what is in `aux`.
#[inline(always)]
pub fn new_file(
    me: Locked,
    caller: Caller,
    kind: FileKind,
    flags: FileFlags,
    open_on: impl FnOnce(Fresh<FileId>),
) -> Result<FileId, Errno> {
    let new = free_file(me.quiet(), caller).ok_or(Errno::ENFILE)?;
    let file = new.id();
    me.fill(new.field(File::refs), 0);
    me.fill(new.field(File::flags), flags);
    open_on(new);
    me.fill(new.field(File::mark), 0);
    me.set(file.row().kind(), kind);
    me.fill(global::file_hint(), file.next());
    Ok(file)
}
/// Who has made a pipe or a socket. Each end of one says it.
#[inline(always)]
pub fn note_maker(me: Locked, caller: Caller, new: Fresh<FileId>) {
    me.fill(new.field(File::uid), caller.process.uid().get());
    me.fill(new.field(File::gid), caller.process.gid().get());
}
/// The first free descriptor gets this open file.
#[inline(always)]
pub fn bind(me: Locked, caller: Caller, file: FileId, closes_with_exec: bool) -> Result<Fd, Errno> {
    let fd = free_descriptor(me.quiet(), caller, 0).ok_or(Errno::EMFILE)?;
    let high = caller.process.fd_high();
    if fd.index() >= high.get() {
        me.set(high, fd.index() + 1);
    }
    me.set(
        caller.place(fd),
        Some(Descriptor::new(file, closes_with_exec)),
    );
    me.add(file.row().refs(), 1);
    Ok(fd)
}

/// `exact` puts the copy at `target`, and otherwise that is where the search for a free descriptor begins.
#[inline(always)]
pub fn dup(
    outside: &mut Outside,
    me: Caller,
    fd: i32,
    target: i32,
    exact: bool,
    closes_with_exec: bool,
) -> Result<Fd, Refusal> {
    let copied = commit_hot(
        outside,
        me.worker,
        |quiet| {
            let file = me.descriptor(fd).ok_or(Errno::EBADF)?.file();
            let place = place_for_copy(quiet, me, fd, target, exact)?;
            let old = me.place(place).get();
            let dropped = old.map(|old| Dropped::with_a_descriptor(quiet, old.file()));
            Ok((file, place, dropped.transpose()?))
        },
        |change, (file, place, dropped)| {
            let refs = change.note_hot(file.row().refs());
            let descriptor = change.note_hot(me.place(place));
            let high = change.note_hot(me.process.fd_high());
            let marked = match dropped {
                Some(dropped) => dropped.go(change.notes()),
                None => change.mark(),
            };
            // Both may be the same file.
            marked.put(refs, refs.get() + 1);
            marked.put(descriptor, Some(Descriptor::new(file, closes_with_exec)));
            if place.index() >= high.get() {
                marked.put(high, place.index() + 1);
            }
            place
        },
    );
    match copied {
        Err(Refusal::NotHere) => dup_over(outside, me, fd, target, closes_with_exec),
        _ => copied,
    }
}
#[inline(always)]
fn place_for_copy(
    quiet: Quiet,
    me: Caller,
    fd: i32,
    target: i32,
    exact: bool,
) -> Result<Fd, Errno> {
    let place = Fd::from_program(target).filter(|target| target.index() < fd_limit(me));
    if !exact {
        // `dup` begins at 0 too. With a limit of 0 it has too many, and has asked for nothing wrong.
        let from = if target == 0 {
            0
        } else {
            place.ok_or(Errno::EINVAL)?.index()
        };
        return free_descriptor(quiet, me, from).ok_or(Errno::EMFILE);
    }
    let place = place.ok_or(Errno::EBADF)?;
    if target == fd {
        return Err(Errno::EINVAL);
    }
    Ok(place)
}
/// Onto a descriptor whose file takes more to close than `Dropped`. `dup` has looked at the numbers.
#[inline(always)]
fn dup_over(
    outside: &mut Outside,
    me: Caller,
    fd: i32,
    target: i32,
    closes_with_exec: bool,
) -> Result<Fd, Refusal> {
    let to = Fd::from_program(target).ok_or(Errno::EBADF)?;
    replace(outside, me.worker, me.process, to, fd, closes_with_exec)?;
    Ok(to)
}

/// Answers whether something is left to be freed, which [`crate::names::reap`] does.
#[inline(always)]
pub fn close(outside: &mut Outside, me: Caller, fd: i32) -> Result<bool, Refusal> {
    let fd = Fd::from_program(fd).ok_or(Errno::EBADF)?;
    let place = me.place(fd);
    let closed = commit_hot(
        outside,
        me.worker,
        |quiet| Dropped::with_a_descriptor(quiet, place.get().ok_or(Errno::EBADF)?.file()),
        |change, dropped| {
            let place = change.note_hot(place);
            dropped.go(change.notes()).put(place, None);
        },
    );
    match closed {
        Err(Refusal::NotHere) => {
            close_apart(outside, me.worker, me.process, fd)?;
            // Nothing dies with a file of the computer. What others have left is for the next one who looks, when this one has an error.
            Ok(is_any_dying())
        }
        _ => closed.map(|()| false),
    }
}
/// The same for a file whose end takes more. What the computer says while it closes one of its files is the answer, as on Linux, and
/// the descriptor is gone all the same. `dup2`, `exec` and the end of a process keep it to themselves.
#[inline(never)]
fn close_apart(
    outside: &mut Outside,
    worker: Owner,
    process: &'static Process,
    fd: Fd,
) -> Result<(), Refusal> {
    /// No descriptor has this number, so nothing comes to the place.
    const NOTHING: i32 = -1;
    let area = worker.area();
    // From a `dup2`, which keeps it to itself.
    area.close_errno().put(0);
    replace(outside, worker, process, fd, NOTHING, false)?;
    Errno::from_number(area.close_errno().get()).map_or(Ok(()), |errno| Err(errno.into()))
}
/// `dup2` and `close` for a file whose end takes more, see `ends::put_descriptor`. What `from` stands for comes to `place`. Another
/// thread may have closed either of them since the first look.
#[inline(never)]
fn replace(
    outside: &mut Outside,
    worker: Owner,
    process: &'static Process,
    place: Fd,
    from: i32,
    closes_with_exec: bool,
) -> Result<(), Refusal> {
    let descriptor = |fd: Fd| process.fds().at(fd.index());
    let is_there = lock::with(outside, worker, |locked| {
        let next = match Fd::from_program(from) {
            None => None,
            Some(from) => {
                let file = descriptor(from).get().ok_or(Errno::EBADF)?.file();
                Some(Descriptor::new(file, closes_with_exec))
            }
        };
        let old = descriptor(place).get();
        if next.is_none() && old.is_none() {
            return Err(Refusal::from(Errno::EBADF));
        }
        let is_there = old.is_some_and(|old| old.file().row().kind().is(FileKind::Folder));
        put_descriptor(locked, process, descriptor(place), next);
        Ok(is_there)
    })?;
    // A socket can close files of the computer that wait in its messages. As on Linux nobody hears what the computer says of those.
    if !is_there {
        worker.area().close_errno().put(0);
    }
    Ok(())
}
/// One reference less to an open file.
#[derive(Clone, Copy)]
pub struct Dropped {
    file: FileId,
    /// The handle behind it and its inode, when this is the last reference.
    last: Option<(HandleId, InodeId)>,
}
impl Dropped {
    /// With a descriptor that closes a process gives up all locks that it has on the file, so while there are any, that is not for
    /// here. Nor is telling somebody that the file is closed. `ends.rs` does both.
    #[inline(always)]
    fn with_a_descriptor(quiet: Quiet, file: FileId) -> Result<Dropped, Refusal> {
        if !global::locks().is(0) {
            return Err(Refusal::NotHere);
        }
        let dropped = Dropped::of(quiet, file)?;
        match dropped.last {
            Some((handle, _)) if is_told_of_end(handle) => Err(Refusal::NotHere),
            _ => Ok(dropped),
        }
    }
    /// `NotHere` for what takes more: the last one of a pipe or a terminal may have to wake others, an unlinked file has pages to
    /// free, and one without a name in memory goes back to the disk Worker. Whoever calls this has seen to the locks of the file.
    #[inline(always)]
    pub fn of(quiet: Quiet, file: FileId) -> Result<Dropped, Refusal> {
        let row = file.row();
        if row.refs().get() > 1 {
            // Those that are left may all be messages, and `ends::drop_file` looks for that.
            if !Network::sockets_passed().is(0) && unix_socket(file).is_some() {
                return Err(Refusal::NotHere);
            }
            return Ok(Dropped { file, last: None });
        }
        if !is_stored(row.kind().get()) || !row.watches().is(0) {
            return Err(Refusal::NotHere);
        }
        let handle = row.open_handle(quiet);
        // One of `/proc` has no inode to count in, see `ends::drop_last`.
        let Node::Stored(inode) = handle.open_node(quiet) else {
            return Err(Refusal::NotHere);
        };
        if inode.row().opens().is(1) && is_leaving(inode.row()) {
            return Err(Refusal::NotHere);
        }
        Ok(Dropped {
            file,
            last: Some((handle, inode)),
        })
    }
    /// The handle and the inode of a file that is closed with this.
    #[inline(always)]
    pub fn last(self) -> Option<(HandleId, InodeId)> {
        self.last
    }
    /// Lets go of it. What goes with it is written down behind what `notes` has already, and then all of that may change.
    #[inline(always)]
    pub fn go<'notes>(self, notes: &'notes mut Notes) -> Marked<'notes> {
        let row = self.file.row();
        let refs = notes.note_hot(row.refs());
        let Some((handle, inode)) = self.last else {
            let marked = notes.mark();
            marked.put(refs, refs.get() - 1);
            return marked;
        };
        let kind = notes.note_hot(row.kind());
        let opened = notes.note_hot(handle.row().node());
        let next = notes.note_hot(handle.row().next());
        let free = notes.note_hot(head().handle_free());
        let opens = notes.note_hot(inode.row().opens());
        let marked = notes.mark();
        // It may have had none since the Worker that closed it was lost.
        marked.put(refs, 0);
        marked.put(kind, FileKind::Free);
        marked.put(opened, None);
        marked.put(next, free.get());
        marked.put(free, Some(handle));
        marked.put(opens, opens.get() - 1);
        marked.fill(global::file_hint(), self.file);
        marked
    }
}

/// Whether an inode goes with its last open file: it is unlinked, or its names have left memory and the disk Worker takes it back.
#[inline(always)]
pub fn is_leaving(row: &Inode) -> bool {
    row.links().is(0) || row.named().is(0) && !row.mode().get().is(FileType::Dir)
}
