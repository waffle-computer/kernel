use std::io;

mod errors;
mod settings;
mod system;
mod temporary;
mod terminal;

fn main() -> io::Result<()> {
    errors::round_trip();
    temporary::check()?;
    system::check()?;
    terminal::check()?;
    println!("temporary files ok");
    Ok(())
}
