//! The path of a file from the root on, which `getcwd` answers and links of `/proc` say. Nothing remembers it, so it is put together
//! from the names, from the last one up to the root.
use crate::calls::begin;
use crate::proc;
use abi::layout::{Errno, dentry_flag};
use abi::{Answer, Refusal, Small};
use ground::bytes::Bytes;
use ground::ids::{EntryId, InodeId, Node, VolumeId};
use ground::lock::{self, Quiet};
use ground::tables::area::STAGE_BYTES;
use ground::tables::store::{Entry, NamePiece, entry_count, head};
use ground::text::Text;
use ground::word::Named;

const SLASH: u8 = b'/';

/// How long a text on the stage is.
#[derive(Clone, Copy)]
pub struct TextBytes(pub u32);
impl TextBytes {
    #[inline(always)]
    pub fn of(text: Text) -> Result<TextBytes, Errno> {
        let bytes = text.bytes();
        if bytes > STAGE_BYTES {
            return Err(Errno::ENAMETOOLONG);
        }
        Ok(TextBytes(bytes))
    }
}
impl Small for TextBytes {
    #[inline(always)]
    fn small(self) -> u32 {
        self.0
    }
}

/// `getcwd`. The path is on the stage then, and `ENOENT` says that the directory has been removed.
#[unsafe(no_mangle)]
pub extern "C" fn getcwd(caller: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let text = Text::begin(me.worker);
        say_path(locked.quiet(), text, me.works_in(locked.quiet())?)?;
        Ok::<_, Refusal>(TextBytes::of(text)?)
    })
    .into()
}

/// Writes the path of a directory, or of any file of `/proc`. `ENOENT` when it has none any more.
#[inline(always)]
pub fn say_path(quiet: Quiet, text: Text, node: Node) -> Result<(), Errno> {
    match node {
        Node::Stored(directory) => say_way(quiet, text, directory, None),
        Node::Computed(file) => proc::say_path(quiet, text, file),
    }
}
/// The path of a name.
#[inline(always)]
pub fn say_entry(quiet: Quiet, text: Text, entry: EntryId) -> Result<(), Errno> {
    let directory = entry.row().parent().get().ok_or(Errno::ENOENT)?;
    say_way(quiet, text, directory, Some(entry))
}
/// The path of a directory, and behind that a name in it. The names are laid out at the end of the stage, the last one first, and go
/// to the text when all of them are there.
#[inline(never)]
fn say_way(
    _: Quiet,
    text: Text,
    directory: InodeId,
    mut last: Option<EntryId>,
) -> Result<(), Errno> {
    let stage = text.area().stage();
    let mut from = STAGE_BYTES;
    let mut at = directory;
    loop {
        let entry = match last.take() {
            Some(entry) => entry,
            None if at == InodeId::ROOT => break,
            None => {
                let child = at;
                at = child.row().parent().get().ok_or(Errno::ENOENT)?;
                name_in(at, child)
                    .or_else(|| hidden_name(child))
                    .ok_or(Errno::ENOENT)?
            }
        };
        let bytes = entry.row().name_bytes();
        // Every step takes room, so this ends even if the tables were wrong.
        if from < text.bytes() + 1 + bytes {
            return Err(Errno::ENAMETOOLONG);
        }
        from -= 1 + bytes;
        stage.put_byte(from, SLASH);
        copy_name(entry.row(), stage.part(from + 1, bytes));
    }
    if from == STAGE_BYTES {
        text.byte(SLASH);
    } else {
        text.copy(stage.part(from, STAGE_BYTES - from));
    }
    Ok(())
}
/// The name of a directory in the one above it.
#[inline(always)]
pub fn name_in(parent: InodeId, child: InodeId) -> Option<EntryId> {
    let mut next = parent.row().first().get();
    while let Some(entry) = next.filter(|entry| !entry.row().child().is(Some(child))) {
        next = entry.row().next().get();
    }
    next
}
/// The name of a directory that something is mounted on. Whoever worked in it before still does.
#[inline(always)]
fn hidden_name(directory: InodeId) -> Option<EntryId> {
    let hides = VolumeId::used().find(|volume| volume.row().covered().is(Some(directory)));
    hides?.row().name().get()
}
/// Fills `to` with the name. Others may be right behind it, so only its own bytes go there.
#[inline(always)]
fn copy_name(entry: &Entry, to: &Bytes) {
    let bytes = to.len();
    if bytes <= Entry::NAME_BYTES {
        to.take(entry.name().part(0, bytes));
        return;
    }
    let mut next = entry.pieces().get();
    let mut done = 0;
    while let Some(piece) = next.filter(|_| done < bytes).map(EntryId::piece) {
        let part = (bytes - done).min(NamePiece::BYTES);
        to.part(done, part).take(piece.bytes().part(0, part));
        next = piece.next().get();
        done += part;
    }
}

/// What a file is called that is no directory. No row says it, so somebody has to look through all names. That is done without the
/// lock, because it can take long, and with the lock it is only looked at again.
#[derive(Clone, Copy)]
pub struct Called {
    file: InodeId,
    /// One of its names, or nothing when it has none.
    entry: Option<EntryId>,
    /// `Head::names` when the search began.
    names: i32,
}
impl Called {
    #[inline(always)]
    pub fn look(file: InodeId) -> Called {
        let names = head().names().load();
        Called {
            file,
            entry: any_name(file),
            names,
        }
    }
    /// The name, if this still holds for `file`. A name that moved during the search may have been missed.
    #[inline(always)]
    pub fn now(self, _: Quiet, file: InodeId) -> Option<Option<EntryId>> {
        let holds = match self.entry {
            Some(entry) => leads_to(entry, file),
            None => self.names & 1 == 0 && head().names().is(self.names),
        };
        (self.file == file && holds).then_some(self.entry)
    }
}
#[inline(never)]
fn any_name(file: InodeId) -> Option<EntryId> {
    let high = head().entry_high().get().min(entry_count());
    (1..high as i32)
        .filter_map(EntryId::from_word)
        .find(|&entry| leads_to(entry, file))
}
/// The rows of long names have no directory.
#[inline(always)]
pub fn leads_to(entry: EntryId, file: InodeId) -> bool {
    let row = entry.row();
    row.child().is(Some(file))
        && !row.parent().is(None)
        && row.length().get() & dentry_flag::GONE as u32 == 0
}
