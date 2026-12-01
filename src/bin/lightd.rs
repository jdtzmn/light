fn main() {
    if let Err(error) = light::broker::run() {
        eprintln!("lightd: {error}");
        std::process::exit(1);
    }
}
