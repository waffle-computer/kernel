//! What a system begins with, from a list: directories, devices, links, files and mounts. What is there already stays, but for what
//! the order says otherwise. So the same list can be made again, from its start or from where it has stopped, and ends the same.
//!
//! Each order is a change of its own. A directory that is missing on the way is one too, and so is each step of a long file that
//! is emptied. Whoever is cut off in between leaves whole ones. All steps of one file are in the same hold of the lock: its path may lead
//! to another one after that.
//!
//! The list comes from the page, which acts as root here. It is a part of the area where no walk writes, so a long one comes in several
//! parts. See `kernel/core/making.ts` for what an order says.
use crate::calls::{Caller, begin, can_be_path};
use crate::create::{Maker, NewFile, put_link_text};
use crate::entries::{Beside, free_pieces, pieces, put_pieces};
use crate::inodes::{Times, dirty_inode, no_room, touch_file};
use crate::leaf::{Last, child_by, last_name, searched, without_slashes};
use crate::missed::{Missed, missing_here};
use crate::mounts::{Room, as_directory, hide};
use crate::needs::Need;
use crate::notices::tell_found;
use crate::pages::{LARGEST, cut_pages, give_back, most_named, place_of, replace_first};
use crate::path::{
    Everywhere, Goal, Miss, Name, Rule, Who, charge_links, count_links_anew, is_in_pieces, same,
    size_of_link, walk_by,
};
use crate::proc;
use crate::renewals;
use crate::room::with_room;
use crate::rooted::rooted;
use crate::shares::{count_rows, may_have};
use crate::stat::{Head64, Question};
use crate::writes::empty_far;
use abi::layout::{
    Errno, FileType, Making, dentry, making_how, mode_flag, order, overflow, store, told,
};
use abi::{Answer, Numbered, Refusal, Reply};
use ground::Cut;
use ground::bytes::Bytes;
use ground::edit::{Edit, Names};
use ground::free::has_free;
use ground::host;
use ground::ids::{EntryId, InodeId, Node, ProcId, Slot};
use ground::lock::Quiet;
use ground::packed::Packed;
use ground::tables::area::{Area, Side};
use ground::tables::processes::{Gid, Uid};
use ground::tables::store::{Mode, PAGE_BYTES, Place};
use ground::word::{OrZero, Own, Word};

/// Makes what `bytes` bytes of a list say, from the order at `from` on. The second number of the answer is where the first order is
/// that isn't done, and the first number says why, or that the same call goes on there.
#[unsafe(no_mangle)]
pub extern "C" fn make_all(caller: u32, from: u32, bytes: u32) -> Reply {
    let (me, mut outside) = begin(caller);
    let next = next_order(me);
    next.put(from as i32);
    let ms = host::now(&outside);
    let made = with_room::<false, _, _>(&mut outside, me.worker, |edit| {
        make_orders(edit, caller, ms, bytes).unpack()
    });
    charge_links(&outside, me.area());
    Reply::with(Answer::from(made), next.get() as u32)
}
/// Where the first order is that isn't done.
#[inline(always)]
fn next_order(me: Caller) -> &'static Own<i32> {
    me.area().reply().at(0)
}
/// This function and those that it calls are not part of the one above, because then all that it has to remember would need a stack.
#[inline(never)]
fn make_orders(edit: Edit, caller: u32, ms: f64, bytes: u32) -> Packed<Result<(), Refusal>> {
    let next = next_order(Caller::of(caller));
    loop {
        let at = next.get() as u32;
        if at == bytes {
            return Packed::new(Ok(()));
        }
        let step = match make_order(edit, caller, ms, at, bytes) {
            Ok(step) => step,
            Err(refusal) => return Packed::new(Err(refusal)),
        };
        edit.savepoint();
        // Not all of it is done, and others may have the lock first.
        if step == 0 {
            return Packed::new(Ok(()));
        }
        next.put((at + step) as i32);
    }
}
/// How long the order is, or 0 when this has made some of its directories, but not all.
#[inline(always)]
fn make_order(edit: Edit, caller: u32, ms: f64, at: u32, bytes: u32) -> Result<u32, Refusal> {
    let list = Caller::of(caller).area().aside();
    if at > bytes || bytes > list.len() {
        return Err(Errno::EINVAL.into());
    }
    let (kind, step) = Order::at(list.part(at, bytes - at))?.kind_and_bytes();
    let is_whole = match kind {
        Making::Directory | Making::Attributes => make_directories(edit, caller, ms, at),
        Making::Device | Making::Link | Making::Later | Making::Text => {
            make_file(edit, caller, ms, at)
        }
        Making::Mount => mount(edit, caller, ms, at),
    };
    Ok(if is_whole.unpack()? { step } else { 0 })
}
#[inline(never)]
fn make_directories(edit: Edit, caller: u32, ms: f64, at: u32) -> Packed<Result<bool, Refusal>> {
    let (work, order) = Work::at(edit, caller, ms, at);
    Packed::new(order.and_then(|order| work.make_directories(order)))
}
#[inline(never)]
fn make_file(edit: Edit, caller: u32, ms: f64, at: u32) -> Packed<Result<bool, Refusal>> {
    let (work, order) = Work::at(edit, caller, ms, at);
    Packed::new(order.and_then(|order| work.make_file(order).map(|()| true)))
}
#[inline(never)]
fn mount(edit: Edit, caller: u32, ms: f64, at: u32) -> Packed<Result<bool, Refusal>> {
    let (work, order) = Work::at(edit, caller, ms, at);
    Packed::new(order.and_then(|order| work.mount(order).map(|()| true)))
}

/// What has to be at a path.
#[derive(Clone, Copy)]
struct Order {
    kind: Making,
    /// The words before its path.
    head: &'static Bytes,
    path: &'static Bytes,
    text: &'static Bytes,
    /// From its start to that of the next one.
    bytes: u32,
}
impl Order {
    const ALIGNED: u32 = 8;
    /// What stands for the bytes of a file.
    const SOURCE_BYTES: u32 = 32;
    #[inline(always)]
    fn at(list: &'static Bytes) -> Result<Order, Errno> {
        if list.len() < order::WORDS {
            return Err(Errno::EINVAL);
        }
        let head = list.part(0, order::WORDS);
        let kind = Making::from_number(head.word(order::KIND) as i32).ok_or(Errno::EINVAL)?;
        let (path, text) = (head.word(order::PATH_LENGTH), head.word(order::TEXT_LENGTH));
        can_be_path(path)?;
        let room = list.len() - order::WORDS;
        if path > room || text > room - path {
            return Err(Errno::EINVAL);
        }
        let order = Order {
            kind,
            head,
            path: list.part(order::WORDS, path),
            text: list.part(order::WORDS + path, text),
            bytes: (order::WORDS + path + text).next_multiple_of(Order::ALIGNED),
        };
        if kind == Making::Later && order.size() > LARGEST {
            return Err(Errno::EFBIG);
        }
        if order.has_fitting_text() {
            Ok(order)
        } else {
            Err(Errno::EINVAL)
        }
    }
    #[inline(always)]
    fn kind_and_bytes(self) -> (Making, u32) {
        (self.kind, self.bytes)
    }
    #[inline(always)]
    fn has_fitting_text(self) -> bool {
        let bytes = self.text.len();
        match self.kind {
            Making::Link => can_be_path(bytes).is_ok(),
            Making::Text => bytes <= PAGE_BYTES,
            Making::Later if self.size() == 0.0 && !self.has(making_how::OF_IMAGE) => bytes == 0,
            Making::Later => bytes == Order::SOURCE_BYTES && self.size() >= 0.0,
            Making::Directory | Making::Attributes | Making::Device | Making::Mount => bytes == 0,
        }
    }
    #[inline(always)]
    fn has(self, how: u32) -> bool {
        self.head.word(order::HOW) & how != 0
    }
    #[inline(always)]
    fn permissions(self) -> u32 {
        self.head.word(order::MODE) & store::PERMISSIONS as u32
    }
    /// The number of a device, or how many pages a volume may fill.
    #[inline(always)]
    fn value(self) -> u32 {
        self.head.word(order::VALUE)
    }
    #[inline(always)]
    fn size(self) -> f64 {
        f64::from_bits(self.head.long(order::FILE_SIZE))
    }
    #[inline(always)]
    fn owner(self) -> Option<Who> {
        self.has(making_how::GIVES_OWNER).then(|| Who {
            uid: Uid(self.head.word(order::UID) as i32),
            gid: Gid(self.head.word(order::GID) as i32),
        })
    }
}

/// How the page follows a path here. Where a name is missing it finds out which one, and in what directory.
#[derive(Clone, Copy)]
pub enum Finding {
    Any,
    /// A missing name can be created only when no path remains, including behind a link.
    Last,
}
impl Rule for Finding {
    #[inline(always)]
    fn top(self, is_link: bool) -> Result<InodeId, Errno> {
        Everywhere.top(is_link)
    }
    #[inline(always)]
    fn above(self, quiet: Option<Quiet>, at: InodeId) -> Result<InodeId, Miss> {
        Everywhere.above(quiet, at)
    }
    #[inline(always)]
    fn enter(self, child: InodeId) -> Result<(), Errno> {
        Everywhere.enter(child)
    }
    #[inline(always)]
    fn behind(self, who: Who, from: InodeId, link: InodeId) -> Result<Who, Errno> {
        Everywhere.behind(who, from, link)
    }
    /// The page is no process, so `/proc/self` leads nowhere for it, as on Linux for a process that this `/proc` doesn't know.
    #[inline(always)]
    fn through(self, link: ProcId) -> Result<(), Errno> {
        if proc::is_own(link) {
            Err(Errno::ENOENT)
        } else {
            Ok(())
        }
    }
    #[inline(always)]
    fn missing(self, area: &Area, directory: InodeId, name: Name, last: bool) -> Refusal {
        let why = missing_here(area, directory, name);
        if matches!(self, Self::Last) && !last {
            Missed::forget(area);
        }
        why
    }
}
/// The page looks from the root without borrowing a process identity. The path is already
/// on the stage, where the first path of a walk begins.
#[inline(always)]
pub fn find_for_page(quiet: Quiet, me: Caller, bytes: u32, follow: bool) -> Result<Node, Refusal> {
    let looks = me.thread.home().get();
    find(quiet, me.area(), looks, bytes, follow, Finding::Any).unpack()
}
#[inline(never)]
fn find(
    quiet: Quiet,
    area: &'static Area,
    looks: Slot,
    bytes: u32,
    follow: bool,
    finding: Finding,
) -> Packed<Result<Node, Refusal>> {
    Missed::forget(area);
    count_links_anew(area);
    let start = Node::ROOT;
    let goal = walk_by(finding, quiet, area, looks, Who::ROOT, start, bytes, follow);
    Packed::new(goal.map(Goal::named))
}
/// The list is being made.
#[derive(Clone, Copy)]
struct Work<'held> {
    edit: Edit<'held>,
    me: Caller,
    /// What the clock says.
    ms: f64,
}
impl Work<'_> {
    /// Goes on with the order at `at`, which was looked at before.
    #[inline(always)]
    fn at(edit: Edit, caller: u32, ms: f64, at: u32) -> (Work, Result<Order, Refusal>) {
        let me = Caller::of(caller);
        let list = me.area().aside();
        let order = Order::at(list.part(at, list.len() - at));
        (Work { edit, me, ms }, order.map_err(Refusal::from))
    }

    // Paths

    /// Puts a path where a walk reads it.
    #[inline(always)]
    fn lay_out(self, path: &Bytes) -> &'static Bytes {
        let room = self.me.area().path(Side::First);
        room.part(0, path.len()).take(path);
        room
    }
    /// Where the first `bytes` of that path lead, through all links.
    #[inline(always)]
    fn walk(self, bytes: u32) -> Result<Node, Refusal> {
        self.walk_to(bytes, true)
    }
    #[inline(always)]
    fn walk_to(self, bytes: u32, follow: bool) -> Result<Node, Refusal> {
        find_for_page(self.edit.quiet(), self.me, bytes, follow)
    }
    /// The file with this name in a directory, if there is one.
    #[inline(always)]
    fn child(self, directory: InodeId, name: Name) -> Result<Option<InodeId>, Refusal> {
        child_by(Finding::Any, self.me.area(), directory, name)
    }

    // Directories

    #[inline(always)]
    fn make_directories(self, order: Order) -> Result<bool, Refusal> {
        /// So many in one hold of the lock.
        const MOST: u32 = 64;
        if order.has(making_how::AS_SEEN) {
            return self.settle_seen(order).map(|()| true);
        }
        for _ in 0..MOST {
            self.lay_out(order.path);
            match self.walk(order.path.len()) {
                Ok(node) => {
                    let question = self.question(order);
                    return self.settle(node, order, question).map(|()| true);
                }
                Err(Refusal::Errno(Errno::ENOENT)) => self.make_missed(order)?,
                Err(refusal) => return Err(refusal),
            }
            self.edit.savepoint();
        }
        Ok(false)
    }
    /// Makes the directory whose name the last walk has missed. Right below `/` it is root's, also when somebody else has `/`: else
    /// they would get the directories of the system too.
    #[inline(always)]
    fn make_missed(self, order: Order) -> Result<(), Refusal> {
        const USUAL: u32 = 0o755;
        let missed = Missed::of(self.me.area())
            .filter(|missed| !missed.is_in_link || order.has(making_how::IS_NEEDED))
            .filter(|_| order.kind == Making::Directory)
            .ok_or(Errno::ENOENT)?;
        let Missed {
            directory, name, ..
        } = missed;
        let new = NewFile::plan_without_room(
            self.edit,
            Who::ROOT,
            directory,
            name,
            0,
            Beside::Beginning,
        )?;
        let maker = Maker {
            kind: FileType::Dir,
            who: if directory == InodeId::ROOT {
                Who::ROOT
            } else {
                owner_of(directory)
            },
            permissions: USUAL,
            aux: 0,
            ms: self.ms,
        };
        new.make(self.edit, maker);
        Ok(())
    }
    /// Gives what is at the path the owner and the mode of the order. Nothing changes when it has them.
    #[inline(always)]
    fn settle(self, node: Node, order: Order, question: Question) -> Result<(), Refusal> {
        const GIVES: u32 =
            making_how::GIVES_OWNER | making_how::GIVES_MODE | making_how::NAMES_COME;
        if !order.has(GIVES) {
            return Ok(());
        }
        // Of `/proc` nobody can change anything.
        let Node::Stored(inode) = node else {
            return Err(Errno::EPERM.into());
        };
        let row = inode.row();
        let old = row.mode().get();
        let mut permitted = old;
        if order.has(making_how::GIVES_MODE) {
            permitted = old.permitting(order.permissions());
        }
        let mut mode = permitted;
        if order.has(making_how::NAMES_COME) {
            if !old.is(FileType::Dir) {
                return Err(Errno::ENOTDIR.into());
            }
            mode = Mode::new(FileType::Dir, mode.bits() | mode_flag::NAMES_COME as u32);
        }
        let owner = order.owner().filter(|owner| !row.uid().is(owner.uid));
        if mode == old && owner.is_none() {
            return Ok(());
        }
        let edit = self.edit;
        // Others may search it now.
        edit.open_names(Names::Stay, inode, inode);
        if mode.has(mode_flag::NAMES_COME) && !old.has(mode_flag::NAMES_COME) {
            // Who has found a name missing has to look again.
            edit.open_names(Names::Come, inode, inode);
        }
        edit.set(row.mode(), mode);
        if let Some(Who { uid, gid }) = owner {
            edit.set(row.uid(), uid);
            edit.set(row.gid(), gid);
        }
        dirty_inode(edit, inode);
        // No program sees that names can come, so that alone is no change for them.
        if owner.is_some() || permitted != old {
            edit.set(row.changed(), Times::take(edit.quiet(), self.ms).latest);
            tell_found(*edit, told::ATTRIBUTES, inode, question);
        }
        Ok(())
    }
    /// The path of the order, which is laid out.
    #[inline(always)]
    fn question(self, order: Order) -> Question {
        let area = self.me.area();
        let bytes = order.path.len();
        Question {
            area,
            who: Who::ROOT,
            thread: self.me.thread,
            start: Node::ROOT,
            bytes,
            follow: true,
            path: Head64::at(area.path(Side::First)).cut(bytes),
            passed: 0,
        }
    }

    // What the page has looked at

    /// The last name of a path that is laid out, in its directory. The page says beside the call where the path begins and what it has
    /// seen there, see `rooted.rs`. Anything else is `EAGAIN`.
    #[inline(always)]
    fn seen(self, order: Order) -> Result<(InodeId, Last, Question), Refusal> {
        let area = self.me.area();
        count_links_anew(area);
        let (directory, question) = rooted(
            self.edit.quiet(),
            area,
            area.asked().at(0),
            self.question(order),
            false,
        )?;
        let name = area.path(Side::First).part(0, question.bytes);
        Ok((directory, Last::of(name), question))
    }
    #[inline(always)]
    fn settle_seen(self, order: Order) -> Result<(), Refusal> {
        self.lay_out(order.path);
        let (directory, last, question) = self.seen(order)?;
        let there = match last {
            Last::Name(name) => self.child(directory, name)?.ok_or(Errno::ENOENT)?,
            Last::Nothing | Last::Here | Last::Above => directory,
        };
        self.settle(Node::Stored(there), order, question)
    }

    // Mounts

    #[inline(always)]
    fn mount(self, order: Order) -> Result<(), Refusal> {
        self.lay_out(order.path);
        let directory = as_directory(self.walk(order.path.len())?)?;
        let row = directory.row();
        if order.has(making_how::IF_EMPTY) {
            if row.is_absent().get() {
                return Err(Need::Names(directory).note(self.me.area()));
            }
            if !row.count().is(0) {
                return Ok(());
            }
        }
        let mut mode = order.permissions();
        if order.has(making_how::NAMES_COME) {
            mode |= mode_flag::NAMES_COME as u32;
        }
        if order.has(making_how::NAMES_COMPUTED) {
            mode |= mode_flag::NAMES_COMPUTED as u32;
        }
        let room = Room {
            pages: order.value(),
            own_room: order.has(making_how::OWN_ROOM).into(),
        };
        match hide(self.edit, directory, mode, room, self.ms) {
            // What is mounted there stays.
            Ok(_) | Err(Refusal::Errno(Errno::EBUSY)) => Ok(()),
            Err(refusal) => Err(refusal),
        }
    }

    // Everything else

    #[inline(always)]
    fn make_file(self, order: Order) -> Result<(), Refusal> {
        let path = self.lay_out(order.path);
        let is_seen = order.has(making_how::AS_SEEN);
        let end = order.path.len();
        // A trailing slash asks for a directory, even when replacing text. An existing directory stays.
        if !is_seen && without_slashes(path, end) < end {
            return self.walk(end).map(|_| ());
        }
        let (directory, last, by) = if is_seen {
            let (directory, last, question) = self.seen(order)?;
            (directory, last, question.who)
        } else if order.kind == Making::Text && order.has(making_how::REPLACES) {
            // Replacement follows the final link too. Only a missing final name may be created.
            let area = self.me.area();
            let looks = self.me.thread.home().get();
            let found = find(self.edit.quiet(), area, looks, end, true, Finding::Last);
            match found.unpack() {
                Ok(Node::Stored(file)) => return self.rewrite(file, order),
                Ok(Node::Computed(_)) => return Ok(()),
                Err(Refusal::Errno(Errno::ENOENT)) => {}
                Err(refusal) => return Err(refusal),
            }
            let missed = Missed::of(area).ok_or(Errno::ENOENT)?;
            (missed.directory, Last::Name(missed.name), Who::ROOT)
        } else {
            let from = last_name(path, end);
            let above = if from > 1 {
                self.walk(from - 1)?
            } else {
                Node::ROOT
            };
            let above = match above {
                Node::Stored(directory) => searched(directory, Who::ROOT)?,
                Node::Computed(_) => above,
            };
            // In `/proc` nobody can make anything. What is there stays as everywhere.
            let Node::Stored(directory) = above else {
                return self.walk_to(end, false).map(|_| ());
            };
            (directory, Last::of(path.part(from, end - from)), Who::ROOT)
        };
        // `/`, `.` and `..` are already there.
        let Last::Name(name) = last else {
            if is_seen {
                return Err(Errno::EEXIST.into());
            }
            return Ok(());
        };
        // Both ways end in the same call, as with two of them this function would need a stack.
        match self.child(directory, name)? {
            Some(_) if is_seen => Err(Errno::EEXIST.into()),
            Some(there) => self.keep(there, order),
            None => {
                let owner = if is_seen {
                    by
                } else {
                    order.owner().unwrap_or(owner_of(directory))
                };
                self.make_new(directory, name, order, by, owner)
            }
        }
    }
    /// `by` needs the right to make it, and then it is `owner`'s.
    #[inline(always)]
    fn make_new(
        self,
        directory: InodeId,
        name: Name<'static>,
        order: Order,
        by: Who,
        owner: Who,
    ) -> Result<(), Refusal> {
        let edit = self.edit;
        let (kind, rows, aux) = match order.kind {
            Making::Device => (FileType::Char, 0, order.value() as i32),
            Making::Link => (FileType::Link, order.text.len(), 0),
            Making::Later => (FileType::File, order.text.len(), 0),
            _ => (FileType::File, 0, 0),
        };
        // A file that a product adds is as any other.
        let beside = if order.has(making_how::AS_SEEN) {
            Beside::Nothing
        } else {
            Beside::Beginning
        };
        let new = NewFile::plan_without_room(edit, by, directory, name, rows, beside)?;
        let flags = if order.has(making_how::OF_IMAGE) {
            mode_flag::OF_IMAGE as u32
        } else {
            0
        };
        let permissions = if kind == FileType::Link {
            ALL_MAY
        } else {
            order.permissions()
        };
        let maker = Maker {
            kind,
            who: owner,
            permissions: permissions | flags,
            aux,
            ms: self.ms,
        };
        let file = new.make(edit, maker);
        let row = file.id().row();
        match order.kind {
            Making::Link => {
                put_link_text(edit, file, order.text);
                if order.has(making_how::IS_OURS) {
                    edit.set(row.accessed(), 0);
                    edit.set(row.modified(), 0);
                }
            }
            Making::Later if !order.text.is_empty() => {
                self.put_text(file.id(), row.source(), order.text)?;
                edit.set(row.size(), order.size());
            }
            Making::Text => fill(self.edit, file.id(), order.text).unpack()?,
            _ => {}
        }
        Ok(())
    }
    /// Something has the name already.
    #[inline(always)]
    fn keep(self, there: InodeId, order: Order) -> Result<(), Refusal> {
        let row = there.row();
        let mode = row.mode().get();
        let is_of_image = mode.is(FileType::File) && mode.has(mode_flag::OF_IMAGE);
        let is_unchanged_link = mode.is(FileType::Link) && row.modified().is(0);
        match order.kind {
            Making::Later if order.has(making_how::OF_IMAGE) && is_of_image => {
                self.renew(there, order)
            }
            Making::Link if order.has(making_how::IS_OURS) && is_unchanged_link => {
                self.lead_elsewhere(there, order.text)
            }
            _ => Ok(()),
        }
    }
    /// Installation replaces backing pages directly. A live mapping, including
    /// one being filled, owns the bytes until its last part is detached.
    #[inline(always)]
    fn may_replace(self, file: InodeId) -> Result<(), Refusal> {
        if let Some(object) = crate::memory_files::object(self.edit.quiet(), file)
            && !object.parts().is(None)
        {
            return Err(Errno::EBUSY.into());
        }
        Ok(())
    }
    /// A program of the system becomes the one of the order, with the first change. See `renewals` for the pages that it has from before.
    #[inline(always)]
    fn renew(self, file: InodeId, order: Order) -> Result<(), Refusal> {
        let edit = self.edit;
        // Those of a renewal that was cut off.
        renewals::finish(edit, file);
        let row = file.row();
        let first = row.source().get();
        let is_same = first.is_some() && is_in_pieces(first, order.text);
        if is_same && row.size().get() == order.size() {
            return Ok(());
        }
        self.may_replace(file)?;
        edit.open(file);
        let former = self.put_text_beside(file, row.source(), order.text)?;
        let times = Times::take(edit.quiet(), self.ms);
        touch_file(edit, file, order.size(), times, None);
        // That takes it for a change by somebody else.
        let bits = row.mode().get().bits() | mode_flag::OF_IMAGE as u32;
        edit.set(row.mode(), Mode::new(FileType::File, bits));
        let left = cut_pages(edit, file, most_named(row), 0);
        let behind = renewals::behind_source(file).filter(|_| left > 0);
        match (behind, former) {
            // What the mark says doesn't matter. This one stays as it is: if its row were free by now, the mark would be written over it,
            // and whoever is cut off here would leave the file with a source that nobody has.
            (Some(behind), Some(_)) => edit.set(behind, former),
            (Some(behind), None) => self.put_text(file, behind, order.text)?,
            (None, _) => free_pieces(edit, row.volume().get(), former),
        }
        renewals::drop_former(edit, file, left);
        Ok(())
    }
    /// Gives a link another text.
    #[inline(always)]
    fn lead_elsewhere(self, link: InodeId, text: &Bytes) -> Result<(), Refusal> {
        let row = link.row();
        if size_of_link(link) == Some(text.len()) && is_in_pieces(row.text().get(), text) {
            return Ok(());
        }
        let edit = self.edit;
        edit.open_names(Names::Move, link, link);
        self.put_text(link, row.text(), text)?;
        edit.set(row.size(), text.len() as f64);
        let latest = Times::take(edit.quiet(), self.ms).latest;
        edit.set(row.changed(), latest);
        edit.set(row.contents(), latest);
        dirty_inode(edit, link);
        Ok(())
    }
    /// Give an existing file the bytes of the order unless it has them. A device stays.
    #[inline(always)]
    fn rewrite(self, file: InodeId, order: Order) -> Result<(), Refusal> {
        let row = file.row();
        let mode = row.mode().get();
        if mode.is(FileType::Dir) {
            return Err(Errno::EISDIR.into());
        }
        self.may_replace(file)?;
        if !mode.is(FileType::File) || self.has_bytes(file, order.text)? {
            return Ok(());
        }
        let edit = self.edit;
        let is_short = row.source().get().is_none() && row.size().get() <= PAGE_BYTES as f64;
        if !is_short || order.text.is_empty() {
            empty_far(edit, file, self.ms, None);
            // The pages that are free now can be taken again only after this change.
            edit.savepoint();
        }
        if order.text.is_empty() {
            return Ok(());
        }
        edit.open(file);
        fill(edit, file, order.text).unpack()?;
        let times = Times::take(edit.quiet(), self.ms);
        touch_file(edit, file, order.text.len() as f64, times, None);
        Ok(())
    }
    /// Whether these are all bytes of a file.
    #[inline(always)]
    fn has_bytes(self, file: InodeId, text: &Bytes) -> Result<bool, Refusal> {
        let row = file.row();
        if row.source().get().is_some() || row.size().get() != text.len() as f64 {
            return Ok(false);
        }
        if text.is_empty() {
            return Ok(true);
        }
        match place_of(row, 0) {
            Place::In(page) => Ok(same(page.bytes().part(0, text.len()), text)),
            Place::Hole => Ok(false),
            Place::OnDisk => Err(Need::Page(file, 0).note(self.me.area())),
        }
    }
    /// Puts a text into rows of its own, and lets `link` of this file lead there. Those that had the old one are free then.
    #[inline(always)]
    fn put_text(
        self,
        file: InodeId,
        link: &'static Word<OrZero<EntryId>>,
        text: &Bytes,
    ) -> Result<(), Refusal> {
        let old = self.put_text_beside(file, link, text)?;
        free_pieces(self.edit, file.row().volume().get(), old);
        Ok(())
    }
    /// The same, but the old one keeps its rows. Answers where it begins.
    #[inline(always)]
    fn put_text_beside(
        self,
        file: InodeId,
        link: &'static Word<OrZero<EntryId>>,
        text: &Bytes,
    ) -> Result<Option<EntryId>, Refusal> {
        let edit = self.edit;
        let volume = file.row().volume().get();
        let rows = pieces(text.len());
        if !may_have::<EntryId>(volume, rows, 0) {
            return Err(Errno::ENOSPC.into());
        }
        if !has_free::<EntryId>(edit.quiet(), rows) {
            return Err(no_room(edit, volume, 0));
        }
        let old = link.get();
        let mut notes = edit.notes();
        let link = notes.note(link);
        let link = notes.mark().later(link);
        put_pieces(edit, link, text);
        count_rows::<EntryId>(edit, volume, rows as i32);
        Ok(old)
    }
}
/// Gives a file of at most one page these bytes, which are no more than that either. They get a new page, so whoever is cut off
/// leaves the old ones whole. And the old page is free only at the end: one that is taken again at once would be written over.
#[inline(never)]
fn fill(edit: Edit, file: InodeId, text: &'static Bytes) -> Packed<Result<(), Refusal>> {
    if text.is_empty() {
        return Packed::new(Ok(()));
    }
    let replaced = replace_first(edit, file).map(|(page, old)| {
        page.bytes().part(0, text.len()).take(text);
        if let Place::In(old) = old {
            give_back(edit, old);
        }
        edit.set(file.row().size(), text.len() as f64);
    });
    Packed::new(replaced)
}
/// Those of every link.
const ALL_MAY: u32 = 0o777;
/// So what stands for the bytes of a file is in one row.
const _: () = assert!(Order::SOURCE_BYTES <= dentry::WORDS - overflow::NAME);
/// What is new belongs to whoever has the directory.
#[inline(always)]
fn owner_of(directory: InodeId) -> Who {
    let row = directory.row();
    Who {
        uid: row.uid().get(),
        gid: row.gid().get(),
    }
}
