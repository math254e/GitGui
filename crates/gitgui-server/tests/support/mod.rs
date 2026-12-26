use std::{
    io,
    process::{Child, ExitStatus},
    time::{Duration, Instant},
};

/// Reap only the child spawned by the test. A reply is not proof of exit.
pub struct TestChild(pub Child);

impl TestChild {
    pub fn wait_for_exit(&mut self) -> io::Result<ExitStatus> {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            if let Some(status) = self.0.try_wait()? {
                return Ok(status);
            }
            if Instant::now() >= deadline {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "test child did not exit",
                ));
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

impl Drop for TestChild {
    fn drop(&mut self) {
        if !matches!(self.0.try_wait(), Ok(Some(_))) {
            let _ = self.0.kill();
            let _ = self.wait_for_exit();
        }
    }
}
