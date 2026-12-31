use crate::waiter::Waiter;
use mio::event::Event;
use mio::{Token, Waker};
use std::io;

const WAKE: Token = Token(1);

/// Wakes a `Poll` that already sleeps, which only a command with threads can do.
#[cfg(any(target_os = "linux", target_feature = "atomics"))]
fn from_another_thread(waiter: &mut Waiter, waker: Waker) -> io::Result<()> {
    use std::thread;
    use std::time::Duration;

    let sender = thread::spawn(move || {
        thread::sleep(Duration::from_millis(50));
        waker.wake().map(|()| waker)
    });
    waiter.wait(WAKE, Event::is_readable, "a wake from another thread")?;
    // The waker stays open until the event was seen.
    sender.join().unwrap().map(drop)
}

#[cfg(not(any(target_os = "linux", target_feature = "atomics")))]
fn from_another_thread(_waiter: &mut Waiter, _waker: Waker) -> io::Result<()> {
    Ok(())
}

pub fn check() -> io::Result<()> {
    let mut waiter = Waiter::new()?;
    let waker = Waker::new(waiter.registry(), WAKE)?;
    waiter.expect_nothing(WAKE, "a new waker")?;
    for what in ["the first wake", "the second wake"] {
        waker.wake()?;
        waiter.wait(WAKE, Event::is_readable, what)?;
        waiter.expect_nothing(WAKE, "one wake")?;
    }
    from_another_thread(&mut waiter, waker)
}
