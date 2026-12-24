//! What `stat` tells about a file of `/proc`.
use super::{Subject, names};
use abi::layout::{Errno, FileType};
use ground::ids::{Node, ProcId, Slot, VolumeId};
use ground::lock::Quiet;
use ground::tables::area::Found;
use ground::tables::processes::{Gid, Uid};
use ground::word::Named;

/// `looks` is the process that asks. A descriptor can outlive the process that its file is about. Then only what does not depend on
/// that one is left.
#[inline(never)]
pub fn stat(quiet: Quiet, file: ProcId, looks: Slot, to: &Found) -> Result<(), Errno> {
    let subject = Subject::of(file).ok_or(Errno::ENOENT)?;
    let size = names::size_of(quiet, subject)?;
    let mode = names::mode_of(quiet, subject);
    let is_directory = mode.is(FileType::Dir);
    let (uid, gid) = owner_of(quiet, subject, is_directory, looks);
    let (volume, made) = root();
    to.file().put(Node::Computed(file).word());
    to.mode().put(crate::stat::shown(mode, volume));
    to.uid().put(uid);
    to.gid().put(gid);
    to.links().put(if is_directory { 2 } else { 1 });
    to.device().put(0);
    to.size().put(size as i64);
    to.accessed().put(made);
    to.modified().put(made);
    to.changed().put(made);
    Ok(())
}
/// The volume, and when its root was made, which is the time of all its files.
#[inline(always)]
fn root() -> (i32, i64) {
    VolumeId::computed().map_or((0, 0), |(volume, root)| {
        (volume.index() as i32, root.row().modified().get())
    })
}
/// What is left of a process that is gone belongs to root when it is a directory. Else to whoever has it open.
#[inline(always)]
fn owner_of(quiet: Quiet, subject: Subject, is_directory: bool, looks: Slot) -> (Uid, Gid) {
    let owner = subject
        .home(quiet)
        .or(if is_directory { None } else { Some(looks) });
    owner.map_or((Uid::ROOT, Gid::ROOT), |owner| {
        (owner.row().uid().get(), owner.row().gid().get())
    })
}
