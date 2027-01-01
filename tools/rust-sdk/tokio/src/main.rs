use std::io;

mod options;
mod processes;
mod tcp;
#[cfg(not(all(target_os = "waffle", not(target_feature = "atomics"))))]
mod threads;
mod udp;
mod unix;

async fn network() -> io::Result<()> {
    tcp::check().await?;
    udp::check().await?;
    unix::check().await?;
    options::check().await?;
    processes::check().await
}

fn main() -> io::Result<()> {
    if let Some(word) = std::env::args().nth(1) {
        println!("{word} from a child");
        return Ok(());
    }
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(network())?;
    #[cfg(not(all(target_os = "waffle", not(target_feature = "atomics"))))]
    threads::check()?;
    println!("network ok");
    Ok(())
}
