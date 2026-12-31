use std::io;

mod pipes;
mod sockets;
mod terminal;
mod waiter;
mod waking;

fn main() -> io::Result<()> {
    terminal::check()?;
    pipes::check()?;
    sockets::check()?;
    waking::check()?;
    println!("mio ok");
    Ok(())
}
