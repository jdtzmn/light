fn main() {
    if let Err(error) = light::broker::run() {
        eprintln!("lightd: {error}");
        std::process::exit(if error.kind() == std::io::ErrorKind::AddrInUse {
            light::ALREADY_RUNNING
        } else {
            1
        });
    }
}
