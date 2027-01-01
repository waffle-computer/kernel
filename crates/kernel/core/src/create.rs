//! A new file, directory or link under a name.
use crate::calls::Caller;
use crate::entries::{Beside, NewEntry, may_add, pieces, put_pieces};
use crate::inodes::{Times, dirty_inode, lacks_room, no_room, touch_directory};
use crate::names::new_name;
use crate::notices::{By, tell};
use crate::path::{Name, Who};
use crate::rights::owner_of_new;
use crate::shares::{count_rows, may_have};
use crate::stat::{Head64, Question};
use abi::Refusal;
use abi::layout::{Errno, FileType, inode, mode_bit, store, told};
use ground::bytes::Bytes;
use ground::edit::{Edit, Names};
use ground::free::{Free, Fresh};
use ground::ids::{EntryId, InodeId, Node};
use ground::packed::Packed;
use ground::tables::area::Side;
use ground::tables::processes::{Gid, Uid};
use ground::tables::store::{Inode, Mode, head};
use ground::word::{Named, Word};

/// So one store does for a directory and for another file.
const _: () = assert!(inode::PARENT == inode::AUX && inode::COUNT == inode::NAMED);

/// The number that programs see. No file of the volume ever had it. All volumes in memory count together, and begin anew.
#[derive(Clone, Copy)]
struct Number {
    from: &'static Word<i32>,
    next: i32,
    file: i32,
}
impl Number {
    /// Nothing when the disk has had as many files as there are numbers.
    #[inline(always)]
    fn next(volume: i32) -> Option<Number> {
        if volume == store::FIRST_VOLUME {
            let from = head().next_file();
            let file = from.get();
            return (1..=store::LAST_FILE).contains(&file).then(|| Number {
                from,
                next: file + 1,
                file,
            });
        }
        let from = head().next_memory_file();
        let file = (from.get() % store::LAST_FILE as u32) as i32 + 1;
        Some(Number {
            from: from.raw(),
            next: file,
            file,
        })
    }
}

/// What a new file is, and what it gets from whoever makes it. `ms` is what the clock said just before.
#[derive(Clone, Copy)]
pub struct Maker {
    pub kind: FileType,
    pub who: Who,
    pub permissions: u32,
    /// What it has beside its size: the socket of a name for one, and 0 for everything else.
    pub aux: i32,
    pub ms: f64,
}
/// A row for a new file of a volume, and its number.
#[derive(Clone, Copy)]
pub struct NewInode {
    inode: Free<InodeId>,
    number: Number,
    volume: i32,
}
impl NewInode {
    #[inline(always)]
    pub fn plan(edit: Edit, volume: i32) -> Result<NewInode, Refusal> {
        if lacks_room(volume) {
            return Err(no_room(edit, volume, 0));
        }
        NewInode::plan_without_room(edit, volume)
    }
    /// The same when the disk is full. The file has to wait there until it can be saved.
    #[inline(always)]
    fn plan_without_room(edit: Edit, volume: i32) -> Result<NewInode, Refusal> {
        // Waiting for the disk wouldn't help.
        if !may_have::<InodeId>(volume, 1, 0) {
            return Err(Errno::ENOSPC.into());
        }
        Ok(NewInode {
            inode: Free::find(edit.quiet()).ok_or_else(|| no_room(edit, volume, 0))?,
            number: Number::next(volume).ok_or(Errno::ENOSPC)?,
            volume,
        })
    }
    #[inline(always)]
    pub fn id(self) -> InodeId {
        self.inode.id
    }
    /// Fills it. `parent` is the directory above a new one. Its readers and those of names wait already.
    #[inline(always)]
    pub fn make(self, edit: Edit, maker: Maker, parent: InodeId, times: Times) -> Fresh<InodeId> {
        let NewInode {
            inode,
            number,
            volume,
        } = self;
        let is_directory = maker.kind == FileType::Dir;
        let row = inode.id.row();

        // Of a free row, only the words that say it is free, or lead to the next one.
        let mut notes = edit.notes();
        let next_file = notes.note(number.from);
        let taking = inode.note(&mut notes);
        let mode = notes.note(row.mode());
        let dirty = notes.note(row.dirty());
        let marked = notes.mark();
        marked.put(next_file, number.next);
        taking.take(marked);
        let new = inode.fresh();
        marked.put(mode, Mode::new(maker.kind, maker.permissions));
        marked.put(dirty, 0);
        marked.fill(new.field(Inode::uid), maker.who.uid);
        marked.fill(new.field(Inode::gid), maker.who.gid);
        // A directory is also named by the `.` in it.
        marked.fill(new.field(Inode::links), if is_directory { 2 } else { 1 });
        marked.fill(new.field(Inode::size), 0.0);
        marked.fill(new.field(Inode::accessed), times.now);
        marked.fill(new.field(Inode::modified), times.now);
        marked.fill(new.field(Inode::changed), times.latest);
        marked.fill(new.field(Inode::volume), volume);
        marked.fill(new.field(Inode::file), number.file);
        marked.fill(new.field(Inode::above), 0);
        // Words that mean one thing for a directory and another for the rest are filled once, for both. The compiler would join two
        // fills of the same word, and then no test can tell any more that it was one. `aux` is the parent of a directory, and its
        // count is `named` for another file.
        let (aux, cookie) = if is_directory {
            (parent.word(), store::FIRST_COOKIE)
        } else {
            (maker.aux, 0)
        };
        marked.fill(new.field(Inode::aux), aux);
        marked.fill(new.field(Inode::count), 0);
        marked.fill(new.field(Inode::cookie), cookie);
        if is_directory {
            marked.fill(new.field(Inode::first), None);
            marked.fill(new.field(Inode::last), None);
        } else {
            marked.fill(new.field(Inode::contents), times.latest);
        }
        count_rows::<InodeId>(edit, volume, 1);
        dirty_inode(edit, inode.id);
        new
    }
}
/// A file that is not there yet, and what making it takes.
#[derive(Clone, Copy)]
pub struct NewFile {
    parent: InodeId,
    entry: NewEntry,
    inode: NewInode,
}
impl NewFile {
    /// Looks whether there can be one with this name in `parent`, where none has it. `text` is how long the text of a link is.
    #[inline(always)]
    pub fn plan(
        edit: Edit,
        who: Who,
        parent: InodeId,
        name: Name<'static>,
        text: u32,
    ) -> Result<NewFile, Refusal> {
        may_add(who, parent, name)?;
        let inode = NewInode::plan(edit, parent.row().volume().get())?;
        Ok(NewFile {
            parent,
            entry: NewEntry::plan(edit, parent, name, text, Beside::Nothing)?,
            inode,
        })
    }
    /// The same for a list of the page. A full disk is no reason to refuse that.
    #[inline(always)]
    pub fn plan_without_room(
        edit: Edit,
        who: Who,
        parent: InodeId,
        name: Name<'static>,
        text: u32,
        beside: Beside,
    ) -> Result<NewFile, Refusal> {
        may_add(who, parent, name)?;
        let inode = NewInode::plan_without_room(edit, parent.row().volume().get())?;
        Ok(NewFile {
            parent,
            entry: NewEntry::plan(edit, parent, name, text, beside)?,
            inode,
        })
    }
    /// Its name in the directory.
    #[inline(always)]
    pub fn name(self) -> EntryId {
        self.entry.id()
    }
    #[inline(always)]
    pub fn make(self, edit: Edit, maker: Maker) -> Fresh<InodeId> {
        let NewFile {
            parent,
            entry,
            inode,
        } = self;
        let times = Times::take(edit.quiet(), maker.ms);
        let owner = owner_of_new(edit.worker(), maker.who);
        let (gid, permissions) = handed_down(parent.row(), owner, maker);
        let maker = Maker {
            who: Who { gid, ..owner },
            permissions,
            ..maker
        };
        edit.open_names(Names::Come, inode.id(), parent);
        let new = inode.make(edit, maker, parent, times);
        let name = entry.give(edit, inode.id());
        if maker.kind == FileType::Dir {
            // By the `..` in the new one.
            edit.add(parent.row().links(), 1);
        }
        touch_directory(edit, parent, times);
        tell(*edit, told::CREATED, inode.id(), By::Name(name), 0);
        new
    }
}
/// The group of a new file, and its permissions. A directory with the set-group bit gives its group to everything in it, and the bit to
/// the directories.
#[inline(always)]
fn handed_down(directory: &Inode, owner: Who, maker: Maker) -> (Gid, u32) {
    let Maker {
        kind,
        who,
        permissions,
        ..
    } = maker;
    if directory.mode().get().bits() & mode_bit::SET_GROUP == 0 {
        return (owner.gid, permissions);
    }
    let gid = directory.gid().get();
    if kind == FileType::Dir {
        return (gid, permissions | mode_bit::SET_GROUP);
    }
    // Nobody makes a program that runs as a group that they aren't in.
    let is_member = who.uid == Uid::ROOT || gid == who.gid;
    if runs_as_group(permissions) && !is_member {
        return (gid, permissions & !mode_bit::SET_GROUP);
    }
    (gid, permissions)
}
/// Whether these permissions make whoever runs the file one of its group.
#[inline(always)]
pub fn runs_as_group(permissions: u32) -> bool {
    const SET_AND_RUN: u32 = mode_bit::SET_GROUP | 0o010;
    permissions & SET_AND_RUN == SET_AND_RUN
}
/// Makes a file at a path that is laid out in the area. Not inlined, because three calls have it. `number` is how long the text of
/// a link is, which lies aside, or what a socket has beside it.
#[inline(never)]
#[expect(clippy::too_many_arguments, reason = "each is one register")]
pub fn make_named(
    edit: Edit,
    caller: u32,
    who: Who,
    start: Node,
    bytes: u32,
    kind: FileType,
    permissions: u32,
    number: u32,
    ms: f64,
) -> Packed<Result<InodeId, Refusal>> {
    let me = Caller::of(caller);
    let question = Question {
        area: me.area(),
        who,
        thread: me.thread,
        start,
        bytes,
        follow: false,
        path: Head64::at(me.area().path(Side::First)),
        passed: 0,
    };
    Packed::new(make_at(edit, me, question, kind, permissions, number, ms))
}
#[inline(always)]
fn make_at(
    edit: Edit,
    me: Caller,
    question: Question,
    kind: FileType,
    permissions: u32,
    number: u32,
    ms: f64,
) -> Result<InodeId, Refusal> {
    let (parent, name) = new_name(edit, question, kind == FileType::Dir)?;
    let (text, aux) = if kind == FileType::Link {
        (number, 0)
    } else {
        (0, number as i32)
    };
    let new = NewFile::plan(edit, question.who, parent, name, text)?;
    let maker = Maker {
        kind,
        who: question.who,
        permissions,
        aux,
        ms,
    };
    let file = new.make(edit, maker);
    if text > 0 {
        put_link_text(edit, file, me.area().aside().part(0, text));
    }
    Ok(file.id())
}
/// Gives a new link its text.
#[inline(always)]
pub fn put_link_text(edit: Edit, new: Fresh<InodeId>, text: &Bytes) {
    // In a row that is free again this would be a page of its next file, so an undo has to put nothing back there.
    let mut notes = edit.notes();
    notes.note(new.id().row().text());
    let marked = notes.mark();
    marked.fill(new.field(Inode::size), text.len() as f64);
    put_pieces(edit, new.field(Inode::text), text);
    let volume = new.id().row().volume().get();
    count_rows::<EntryId>(edit, volume, pieces(text.len()) as i32);
}
