//! All that the page learns about a file in one look, by its path or as an open one. It decides by that what to do. The call that then
//! changes something looks whether all is still so, see `rooted.rs`, and says `EAGAIN` when it isn't. So nothing has to stay as it is
//! between the two, and the page never holds the lock while JavaScript thinks.
//!
//! Everything is of one moment. That is why it is one call: with two, the file could be another one by the second. `stat` says less,
//! because every program waits for it.
//!
//! No program can make these calls. See `kernel/core/facts.ts` for where all of it is.
use crate::calls::{Behind, Caller, begin, can_be_path};
use crate::names::is_within;
use crate::path::{Who, charge_links, count_links_anew, lay_out_link, size_of_link};
use crate::rooted::{End, Path};
use crate::stat::read_row;
use crate::terminals::{self, TerminalName};
use crate::whole_path::{TextBytes, say_path};
use abi::layout::{Errno, FactsText, FileType, MountState, facts_have, mode_flag, store};
use abi::{Answer, Numbered, Refusal};
use ground::Cut;
use ground::ids::{EntryId, InodeId, Node, VolumeId};
use ground::lock::{self, Quiet};
use ground::packed::Packed;
use ground::tables::area::{Area, Side};
use ground::tables::store::head;
use ground::text::Text;

/// About what is at a path. It is on the stage, and begins at the directory that the page says beside the call. `path_how` says how to
/// follow it. When only the last name is missing, all but the file is told. `ENOENT` with `SHORT` tells of an earlier one.
#[unsafe(no_mangle)]
pub extern "C" fn facts_of(caller: u32, bytes: u32, wants: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    let told = lock::with(&mut outside, me.worker, |locked| {
        at_path(locked.quiet(), caller, bytes, wants).unpack()
    });
    charge_links(&outside, me.area());
    told.into()
}
/// About an open file. It has no name here, and the page acts as root there.
#[unsafe(no_mangle)]
pub extern "C" fn facts_of_open(caller: u32, fd: i32, wants: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    let told = lock::with(&mut outside, me.worker, |locked| {
        behind(locked.quiet(), caller, fd, wants).unpack()
    });
    charge_links(&outside, me.area());
    told.into()
}

#[inline(never)]
fn at_path(quiet: Quiet, caller: u32, bytes: u32, wants: u32) -> Packed<Result<(), Refusal>> {
    let me = Caller::of(caller);
    let area = me.area();
    area.facts().have().put(0);
    count_links_anew(area);
    let told = look(quiet, area, bytes).and_then(|end| {
        tell_name(area, end);
        let owner = end.owner(area.asked().at(0));
        tell(
            quiet,
            me,
            end.found,
            Some(end.directory),
            end.who,
            owner,
            wants,
        )?;
        if end.is_short {
            // Now all of it is told. After another `ENOENT` nothing is.
            let have = area.facts().have();
            have.put(have.get() | facts_have::SHORT);
            return Err(Errno::ENOENT.into());
        }
        Ok(())
    });
    Packed::new(told)
}
#[inline(always)]
fn look(quiet: Quiet, area: &'static Area, bytes: u32) -> Result<End, Refusal> {
    if bytes > 0 {
        can_be_path(bytes)?;
    }
    Path::seen(quiet, area, area.asked().at(0), bytes)
}
#[inline(never)]
fn behind(quiet: Quiet, caller: u32, fd: i32, wants: u32) -> Packed<Result<(), Refusal>> {
    let me = Caller::of(caller);
    let facts = me.area().facts();
    facts.have().put(0);
    let told = opened(quiet, me, fd).and_then(|node| {
        facts.name_bytes().put(0);
        facts.kept_by().put(0);
        let Node::Stored(inode) = node else {
            return tell_path_only(quiet, me, node, wants);
        };
        tell(quiet, me, Some(inode), None, Who::ROOT, Who::ROOT, wants)
    });
    Packed::new(told)
}
#[inline(always)]
fn opened(quiet: Quiet, me: Caller, fd: i32) -> Result<Node, Refusal> {
    let file = me.descriptor(fd).ok_or(Errno::EBADF)?.file().row();
    // Everything else has no row that could be told of.
    let Behind::Store = Behind::of(Some(file.open_kind(quiet))) else {
        return Err(Errno::EXDEV.into());
    };
    Ok(file.open_handle(quiet).open_node(quiet))
}
/// What is in `/proc` has no row either, but it has a path.
#[inline(always)]
fn tell_path_only(quiet: Quiet, me: Caller, node: Node, wants: u32) -> Result<(), Refusal> {
    if wants != FactsText::Path as u32 {
        return Err(Errno::EXDEV.into());
    }
    tell(
        quiet,
        me,
        None,
        None,
        Who::ROOT,
        Who::ROOT,
        FactsText::Link as u32,
    )?;
    tell_path(quiet, me, node)
}
#[inline(always)]
fn tell_path(quiet: Quiet, me: Caller, node: Node) -> Result<(), Refusal> {
    let text = Text::begin(me.worker);
    say_path(quiet, text, node)?;
    me.area().facts().text_bytes().put(TextBytes::of(text)?.0);
    Ok(())
}

/// Where the path has ended. The name is copied before the text goes to where the path is.
#[inline(always)]
fn tell_name(area: &Area, end: End) {
    let End {
        directory,
        name,
        is_own_name,
        has_slash,
        ..
    } = end;
    let facts = area.facts();
    let bytes = name.len().min(store::LONGEST_NAME as u32);
    facts.name().part(0, bytes).take(name.part(0, bytes));
    facts.name_bytes().put(bytes);
    let at = name.place() - area.path(Side::First).place();
    facts.name_at().put(if is_own_name { at } else { 0 });
    let kept_by = end.may_change_name().err();
    facts.kept_by().put(kept_by.map_or(0, Numbered::number));
    let comes = directory.row().mode().get().has(mode_flag::NAMES_COME);
    let bit = |holds: bool, bit: u32| if holds { bit } else { 0 };
    facts.have().put(
        bit(is_own_name, facts_have::OWN_NAME)
            | bit(has_slash, facts_have::SLASH)
            | bit(comes, facts_have::NAMES_COME),
    );
}
/// The file, if there is one, and the text that the page wants. An open file was found in no directory.
#[inline(always)]
fn tell(
    quiet: Quiet,
    me: Caller,
    found: Option<InodeId>,
    directory: Option<InodeId>,
    who: Who,
    owner: Who,
    wants: u32,
) -> Result<(), Refusal> {
    let area = me.area();
    let facts = area.facts();
    facts.moved().put(head().moved().get());
    facts.directory().put(directory);
    facts.parent().put(directory.map_or(0, number_of));
    facts.user().put(who.uid);
    facts.owner().put(owner.uid);
    facts.inode().put(found);
    facts.text_bytes().put(0);
    if let Some(inode) = found {
        tell_file(area, inode)?;
    }
    let place = found.filter(|inode| inode.row().mode().get().is(FileType::Dir));
    if wants == FactsText::Path as u32 {
        // What an open file is called now, a link in `/proc/self/fd` says.
        let of = place.or(directory).ok_or(Errno::ENOTDIR)?;
        return tell_path(quiet, me, Node::Stored(of));
    }
    if let Some(place) = place.filter(|_| wants == FactsText::Place as u32) {
        return tell_path(quiet, me, Node::Stored(place));
    }
    if wants == FactsText::Volumes as u32 && place.is_some_and(|place| has_volumes(quiet, place)) {
        let have = facts.have();
        have.put(have.get() | facts_have::VOLUMES);
    }
    let is_link = |inode: &InodeId| inode.row().mode().get().is(FileType::Link);
    if let Some(link) = found.filter(is_link)
        && let Some(bytes) = size_of_link(link)
    {
        lay_out_link(area, link, bytes, area.path(Side::First));
        facts.text_bytes().put(bytes);
    }
    Ok(())
}
/// Whether this directory is the top of a mounted volume, or has one below it. By the rows and not by the paths: that is one moment, and
/// a path can be too long to be said.
#[inline(never)]
fn has_volumes(quiet: Quiet, directory: InodeId) -> bool {
    VolumeId::used()
        .filter(|volume| volume.row().state().is(MountState::Mounted))
        .filter_map(|volume| volume.row().root().get())
        .any(|root| is_within(quiet, root, directory))
}
#[inline(always)]
fn tell_file(area: &Area, inode: InodeId) -> Result<(), Refusal> {
    let (row, facts) = (inode.row(), area.facts());
    // Nobody changes it now, so it can always be read.
    if !read_row(area, facts.found(), inode, row.seq().get()) {
        ground::broken(ground::Place::UnreadableInode, inode.number());
    }
    if let Some(name) = TerminalName::at(row) {
        if !name.is_there() {
            return Err(Errno::ENOENT.into());
        }
        // The number stays that of the node, by which the page asks for the same file again.
        terminals::tell_rights(facts.found(), name);
    }
    let mode = row.mode().get();
    let is_directory = mode.is(FileType::Dir);
    facts.volume().put(row.volume().get());
    // Those words of a directory say something else.
    facts.contents().put(if is_directory {
        0
    } else {
        row.contents().get()
    });
    let mut have = facts.have().get();
    if mode.has(mode_flag::OF_IMAGE) {
        have |= facts_have::OF_IMAGE;
    }
    let source = row.source().get().filter(|_| mode.is(FileType::File));
    if let Some(source) = source.map(EntryId::piece) {
        let words = facts.source();
        words.take(source.bytes().part(0, words.len()));
        have |= facts_have::SOURCE;
    }
    facts.have().put(have);
    Ok(())
}
#[inline(always)]
fn number_of(inode: InodeId) -> i32 {
    inode.row().file().get() & !store::ON_DISK
}
