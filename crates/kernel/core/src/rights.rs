//! For whom the page changes something. It is root, and a program can put a link where the page works, which leads to what belongs
//! to the system. So the page is root only at the place that a path says word for word. Behind a link it may do what a program may.
//!
//! It looks under the same hold of the lock as the change, so nobody can move the link in between. Where the page isn't root, the call
//! changes nothing and says `ENOTCAPABLE`, and the page makes it once more as the programs' user. Nothing is lost when somebody
//! comes between the two: what that user may do, a program may do at any time.
//!
//! Only the page's own area says for whom it acts. No program can write there, and nobody looks at it when a Worker calls.
use crate::calls::Caller;
use crate::leaf::{Last, Leaf, child_with, last_name, without_slashes};
use crate::path::{Dots, Miss, Name, SLASH, Who, above};
use crate::rooted::rooted;
use crate::stat::Question;
use abi::Refusal;
use abi::layout::{ActsAs, Errno, FileType, path_how, store};
use ground::Cut;
use ground::bytes::Bytes;
use ground::ids::{InodeId, Node, Owner, Slot};
use ground::lock::Quiet;
use ground::packed::Packed;
use ground::tables::area::{Area, Asked, Side};
use ground::tables::processes::Uid;

/// The same question, asked by whoever the page acts for. A program always acts for itself.
#[inline(always)]
pub fn settled(
    quiet: Quiet,
    me: Caller,
    question: Question,
    is_aside: bool,
) -> Result<Question, Refusal> {
    if me.worker != Owner::PAGE {
        return Ok(question);
    }
    let area = question.area;
    let asked = area.asked().at(is_aside as u32);
    let is_rooted = asked.how().get() & path_how::IS_ROOTED != 0;
    let is_itself = area.acts_as().get() == Some(ActsAs::Itself);
    if is_itself && !is_rooted && asked.file().is(0) {
        return Ok(question);
    }
    if is_aside {
        let text = area.aside().part(0, question.bytes);
        area.path(Side::First).take(text);
    }
    question.lay_out();
    if is_rooted {
        let (_, question) = rooted(quiet, area, asked, question, is_aside)?;
        return Ok(question);
    }
    let looks = question.thread.home().get();
    look(quiet, area, asked, looks, question.start, question.bytes).unpack()?;
    let who = match area.acts_as().get() {
        Some(ActsAs::User) => Who::PROGRAMS,
        _ => question.who,
    };
    Ok(Question { who, ..question })
}
/// Whether the page may go on as it says. The path is laid out already, and stays so.
#[inline(never)]
fn look(
    quiet: Quiet,
    area: &'static Area,
    asked: &'static Asked,
    looks: Slot,
    start: Node,
    bytes: u32,
) -> Packed<Result<(), Refusal>> {
    let leaf = Leaf::at(quiet, area, looks, Who::ROOT, start, bytes);
    Packed::new(may_go_on(quiet, area, asked, leaf, start, bytes))
}
#[inline(always)]
fn may_go_on(
    quiet: Quiet,
    area: &'static Area,
    asked: &'static Asked,
    leaf: Result<Leaf, Refusal>,
    start: Node,
    bytes: u32,
) -> Result<(), Refusal> {
    let acts = area.acts_as().get().unwrap_or(ActsAs::User);
    let is_as_it_says = matches!(acts, ActsAs::Itself | ActsAs::User | ActsAs::ForUser);
    let leaf = match leaf {
        Ok(leaf) => leaf,
        Err(Refusal::Errno(_)) if asked.file().is(0) => {
            // The call finds the same, or that the user may not know it.
            return if is_as_it_says {
                Ok(())
            } else {
                Err(Errno::ENOTCAPABLE.into())
            };
        }
        Err(refusal) => return Err(refusal),
    };
    let (Node::Stored(parent), Node::Stored(start)) = (leaf.parent, start) else {
        // The page can have seen a computed directory, but nobody can remove it.
        return if is_as_it_says && asked.file().is(0) {
            Ok(())
        } else {
            Err(Errno::EPERM.into())
        };
    };
    let found = found_at(quiet, area, parent, leaf.last)?;
    expect(asked, found)?;
    if is_as_it_says || is_root_at(area, start, bytes, parent, found, acts)? {
        return Ok(());
    }
    Err(Errno::ENOTCAPABLE.into())
}
/// What has the last name of the path, if anything does. A link stands for itself.
#[inline(always)]
fn found_at(
    quiet: Quiet,
    area: &Area,
    parent: InodeId,
    last: Last,
) -> Result<Option<InodeId>, Refusal> {
    match last {
        Last::Nothing => Ok(Some(InodeId::ROOT)),
        Last::Here => Ok(Some(parent)),
        Last::Above => above(Some(quiet), parent)
            .map(Some)
            .map_err(Miss::when_quiet),
        Last::Name(name) => child_with(area, parent, name),
    }
}
/// Whether the name is still the one of the file that the page means, and that has the contents that the page has seen. Otherwise
/// the page has to look again. Only when nothing has the name, there is none.
#[inline(always)]
pub fn expect(asked: &Asked, found: Option<InodeId>) -> Result<(), Refusal> {
    let file = asked.file().get();
    if file == 0 {
        return Ok(());
    }
    let row = found.ok_or(Errno::ENOENT)?.row();
    let is_it = row.volume().is(asked.volume().get()) && row.file().get() & !store::ON_DISK == file;
    let (since, changed) = (asked.since().get(), asked.changed().get());
    let has_same_bytes = row.contents().is(since) && row.size().get() == asked.size().get();
    if !is_it || since != 0 && !has_same_bytes || changed != 0 && !row.changed().is(changed) {
        return Err(Errno::EAGAIN.into());
    }
    Ok(())
}
#[inline(always)]
fn is_root_at(
    area: &'static Area,
    start: InodeId,
    bytes: u32,
    parent: InodeId,
    found: Option<InodeId>,
    acts: ActsAs,
) -> Result<bool, Refusal> {
    let path = area.path(Side::First);
    let end = last_name(path, without_slashes(path, bytes));
    if !is_word_for_word(path, end, start, parent)? {
        return Ok(false);
    }
    if acts == ActsAs::Name {
        return Ok(true);
    }
    let Some(inode) = found else {
        // A new file is the system's when its directory is.
        return Ok(acts == ActsAs::File || is_roots(parent));
    };
    let is_link = inode.row().mode().get().is(FileType::Link);
    if is_link || is_planted(parent, inode) {
        return Ok(false);
    }
    Ok(acts == ActsAs::File || is_roots(inode))
}
/// The same for a file that is open.
#[inline(always)]
pub fn expect_open(me: Caller, inode: InodeId) -> Result<(), Refusal> {
    if me.worker == Owner::PAGE {
        expect(me.area().asked().at(0), Some(inode))
    } else {
        Ok(())
    }
}
/// Whose a new file is. What the page makes in a directory of the system belongs to the programs' user from the start.
#[inline(always)]
pub fn owner_of_new(worker: Owner, maker: Who) -> Who {
    if worker == Owner::PAGE && worker.area().acts_as().get() == Some(ActsAs::Owned) {
        return Who::PROGRAMS;
    }
    maker
}
#[inline(always)]
pub fn is_roots(inode: InodeId) -> bool {
    inode.row().uid().is(Uid::ROOT)
}
/// Whether a program can have given a file of the system this second name.
#[inline(always)]
pub fn is_planted(parent: InodeId, inode: InodeId) -> bool {
    let row = inode.row();
    if row.mode().get().is(FileType::Dir) || !is_roots(inode) || row.links().is(1) {
        return false;
    }
    !is_only_roots(parent)
}
/// Whether nobody but root can change the names in a directory.
#[inline(always)]
pub fn is_only_roots(directory: InodeId) -> bool {
    const WRITABLE_BY_OTHERS: u32 = 0o022;
    is_roots(directory) && directory.row().mode().get().bits() & WRITABLE_BY_OTHERS == 0
}

/// Whether `directory` is the one that these names lead to when none of them is a link. It goes from the last one up, and each `..`
/// takes away the name before it. Above the root there is only the root again.
#[inline(always)]
pub fn is_word_for_word(
    path: &'static Bytes,
    mut end: u32,
    start: InodeId,
    directory: InodeId,
) -> Result<bool, Refusal> {
    let mut at = directory;
    let mut taken_away = 0;
    loop {
        while end > 0 && path.byte(end - 1) == SLASH {
            end -= 1;
        }
        if end == 0 {
            return Ok(at == start);
        }
        let from = last_name(path, end);
        let name = path.part(from, end - from);
        end = from;
        match Dots::of(name) {
            Dots::Here => {}
            Dots::Above => taken_away += 1,
            Dots::Neither if taken_away > 0 => taken_away -= 1,
            Dots::Neither => {
                let Some(parent) = parent_with(at, start, name)? else {
                    return Ok(false);
                };
                at = parent;
            }
        }
    }
}
/// The directory above this one, when it has this name there.
#[inline(always)]
fn parent_with(
    at: InodeId,
    start: InodeId,
    name: &'static Bytes,
) -> Result<Option<InodeId>, Refusal> {
    if at == start {
        return Ok(None);
    }
    let Some(parent) = at.row().parent().get() else {
        return Ok(None);
    };
    let entry = Name::new(name).find(parent).map_err(Miss::when_quiet)?;
    let has_it = entry.is_some_and(|entry| entry.row().child().is(Some(at)));
    Ok(has_it.then_some(parent))
}
