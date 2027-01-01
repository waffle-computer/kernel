use nix::poll::{PollFd, PollFlags, PollTimeout, ppoll};
use nix::sys::epoll::{Epoll, EpollCreateFlags, EpollEvent, EpollFlags};
use nix::sys::eventfd::{EfdFlags, EventFd};
use nix::sys::inotify::{AddWatchFlags, InitFlags, Inotify};
use nix::sys::mman::{MapFlags, ProtFlags, mmap_anonymous, munmap};
use nix::sys::resource::{Resource, getrlimit, setrlimit};
use nix::sys::signal::{SigSet, Signal, raise};
use nix::sys::signalfd::{SfdFlags, SignalFd};
use nix::sys::time::TimeSpec;
use nix::time::{ClockId, ClockNanosleepFlags, clock_nanosleep};
use std::num::NonZeroUsize;
use std::os::fd::AsFd;

const KEY: u64 = 7;

fn wait() -> nix::Result<()> {
    let counter = EventFd::from_flags(EfdFlags::EFD_CLOEXEC | EfdFlags::EFD_NONBLOCK)?;
    let epoll = Epoll::new(EpollCreateFlags::EPOLL_CLOEXEC)?;
    epoll.add(&counter, EpollEvent::new(EpollFlags::EPOLLIN, KEY))?;
    let mut events = [EpollEvent::empty()];
    assert_eq!(epoll.wait(&mut events, PollTimeout::ZERO)?, 0);
    counter.write(3)?;
    assert_eq!(epoll.wait(&mut events, PollTimeout::NONE)?, 1);
    assert_eq!(events[0].data(), KEY);
    let mut fds = [PollFd::new(counter.as_fd(), PollFlags::POLLIN)];
    assert_eq!(ppoll(&mut fds, Some(TimeSpec::new(0, 0)), None)?, 1);
    assert_eq!(counter.read()?, 3);
    Ok(())
}

fn watch() -> nix::Result<()> {
    std::fs::create_dir("watched").unwrap();
    let inotify = Inotify::init(InitFlags::IN_NONBLOCK)?;
    let watch = inotify.add_watch("watched", AddWatchFlags::IN_CREATE)?;
    std::fs::write("watched/new", "").unwrap();
    let events = inotify.read_events()?;
    assert_eq!(events.len(), 1);
    assert_eq!(
        (events[0].wd, events[0].mask),
        (watch, AddWatchFlags::IN_CREATE)
    );
    assert_eq!(events[0].name.as_deref(), Some("new".as_ref()));
    inotify.rm_watch(watch)?;
    std::fs::remove_dir_all("watched").unwrap();
    Ok(())
}

fn signal() -> nix::Result<()> {
    let mask = SigSet::from(Signal::SIGUSR1);
    mask.thread_block()?;
    let signals = SignalFd::with_flags(&mask, SfdFlags::SFD_NONBLOCK)?;
    assert!(signals.read_signal()?.is_none());
    raise(Signal::SIGUSR1)?;
    let info = signals.read_signal()?.unwrap();
    assert_eq!(info.ssi_signo, Signal::SIGUSR1 as u32);
    mask.thread_unblock()
}

fn clock() -> nix::Result<()> {
    let clock = ClockId::CLOCK_MONOTONIC;
    let start = clock.now()?;
    let pause = TimeSpec::new(0, 1_000_000);
    clock_nanosleep(clock, ClockNanosleepFlags::empty(), &pause)?;
    assert!(clock.now()? >= start + pause);
    Ok(())
}

fn memory() -> nix::Result<()> {
    let length = NonZeroUsize::new(4096).unwrap();
    let access = ProtFlags::PROT_READ | ProtFlags::PROT_WRITE;
    // SAFETY: The mapping is new and nothing uses it after munmap.
    unsafe {
        let memory = mmap_anonymous(None, length, access, MapFlags::MAP_PRIVATE)?;
        memory.write_bytes(1, length.get());
        munmap(memory, length.get())
    }
}

fn limit() -> nix::Result<()> {
    let (_, hard) = getrlimit(Resource::RLIMIT_NOFILE)?;
    setrlimit(Resource::RLIMIT_NOFILE, 64, hard)?;
    assert_eq!(getrlimit(Resource::RLIMIT_NOFILE)?, (64, hard));
    Ok(())
}

pub fn check() -> nix::Result<()> {
    wait()?;
    watch()?;
    signal()?;
    clock()?;
    memory()?;
    limit()?;
    println!("nix events");
    Ok(())
}
