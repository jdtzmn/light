//! Descriptors held back, so the work that frees descriptors can still run when lightd is out of them: taking a
//! client that asks to kill a session, and the request to the session's host that kills it. Sessions and
//! clients cannot take what is held.
use std::{fs::File, io, sync::Mutex};

const SIZE: usize = 8;
/// Clients are served while at least this many are held; past that they are refused, so one is always left to
/// refuse the next with.
const SERVE_WITH: usize = 2;

static HELD: Mutex<Vec<File>> = Mutex::new(Vec::new());

fn held() -> std::sync::MutexGuard<'static, Vec<File>> {
    HELD.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn reserve_one(held: &mut Vec<File>) -> bool {
    File::open("/dev/null").map(|file| held.push(file)).is_ok()
}

pub fn out_of_descriptors(error: &io::Error) -> bool {
    matches!(error.raw_os_error(), Some(libc::EMFILE | libc::ENFILE))
}

/// Holds back as many as are missing and can be had.
pub fn fill() {
    let mut held = held();
    while held.len() < SIZE && reserve_one(&mut held) {}
}

/// Whether too few are held to serve another client.
pub fn low() -> bool {
    held().len() < SERVE_WITH
}

/// Runs `attempt` with one descriptor freed from the reserve, which is held again afterwards if one can be had.
/// For what must work out of descriptors even though a failed attempt costs something (accept() on BSD drops the
/// waiting client when it fails).
pub fn lend<T>(attempt: impl FnOnce() -> io::Result<T>) -> io::Result<T> {
    // Not locked across the attempt: it may wait seconds, and the event loop reads the reserve every turn.
    drop(held().pop());
    let result = attempt();
    reserve_one(&mut held());
    result
}

/// Runs `attempt`, and again with one descriptor from the reserve if it failed for want of them.
pub fn borrow<T>(mut attempt: impl FnMut() -> io::Result<T>) -> io::Result<T> {
    match attempt() {
        Err(error) if out_of_descriptors(&error) => lend(attempt),
        result => result,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{sync::mpsc, thread, time::Duration};

    #[test]
    fn reading_the_reserve_does_not_wait_for_a_lent_attempt() {
        fill();
        let (started, running) = mpsc::channel();
        let (finish, finished) = mpsc::channel::<()>();
        let lender = thread::spawn(move || {
            lend(|| {
                started.send(()).unwrap();
                finished.recv().unwrap();
                Ok(())
            })
        });
        running.recv().unwrap();
        let (done, reads) = mpsc::channel();
        thread::spawn(move || {
            low();
            fill();
            done.send(()).unwrap();
        });
        let read = reads.recv_timeout(Duration::from_secs(2));
        finish.send(()).unwrap();
        lender.join().unwrap().unwrap();
        read.expect("low() and fill() waited for the lent attempt");
    }
}
