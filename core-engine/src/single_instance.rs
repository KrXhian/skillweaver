// Copyright 2026 Frobbly Foundation
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     https://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

//! Single-instance GUI lock and loopback wake listener.
//! Never used in `--mcp` mode so MCP servers run independently alongside the GUI.

use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

const LOCK_FILE_NAME: &str = "gui-instance.lock";
const WAKE_PORT_FILE_NAME: &str = "gui-wake.port";
const WAKE_PAYLOAD: &[u8] = b"WAKE\n";

fn state_dir() -> Option<PathBuf> {
    dirs::home_dir().map(|h| h.join(".skillweaver"))
}

fn open_exclusive_lock(path: &Path) -> std::io::Result<File> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut opts = OpenOptions::new();
    opts.read(true).write(true).create(true).truncate(false);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // Exclusive access (share_mode = 0) guarantees only one GUI holds this lock.
        opts.share_mode(0);
    }
    opts.open(path)
}

/// Active primary-instance guard holding the exclusive lock file and wake listener.
pub struct InstanceGuard {
    _lock_file: File,
    port_file: PathBuf,
    wake_addr: String,
    stop: Arc<AtomicBool>,
}

impl InstanceGuard {
    /// Spawns the loopback wake listener thread that invokes `on_wake` when a
    /// secondary GUI launch signals this instance.
    pub fn start_wake_listener<F>(&self, on_wake: F)
    where
        F: Fn() + Send + Sync + 'static,
    {
        let Ok(listener) = TcpListener::bind(&self.wake_addr) else {
            return;
        };
        let Ok(local_addr) = listener.local_addr() else {
            return;
        };
        let _ = fs::write(&self.port_file, local_addr.port().to_string());
        let _ = listener.set_nonblocking(true);
        let stop = Arc::clone(&self.stop);

        std::thread::Builder::new()
            .name("sw-single-instance-wake".to_string())
            .spawn(move || {
                while !stop.load(Ordering::Relaxed) {
                    match listener.accept() {
                        Ok((mut stream, _)) => {
                            let _ = stream.set_read_timeout(Some(Duration::from_millis(250)));
                            let mut buf = [0u8; 32];
                            if let Ok(n) = stream.read(&mut buf) {
                                if buf[..n].starts_with(b"WAKE") {
                                    on_wake();
                                }
                            }
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                            std::thread::sleep(Duration::from_millis(80));
                        }
                        Err(_) => {
                            std::thread::sleep(Duration::from_millis(120));
                        }
                    }
                }
            })
            .ok();
    }
}

impl Drop for InstanceGuard {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        let _ = fs::remove_file(&self.port_file);
    }
}

/// Outcome of attempting to acquire the GUI single-instance lock.
pub enum AcquireOutcome {
    Primary(InstanceGuard),
    SecondarySignaled,
}

/// Attempts to acquire the single-instance lock in `dir`.
/// If another GUI instance already holds it, signals it over loopback and returns `SecondarySignaled`.
pub fn acquire_in_dir(dir: &Path) -> AcquireOutcome {
    let lock_path = dir.join(LOCK_FILE_NAME);
    let port_file = dir.join(WAKE_PORT_FILE_NAME);
    match open_exclusive_lock(&lock_path) {
        Ok(lock_file) => AcquireOutcome::Primary(InstanceGuard {
            _lock_file: lock_file,
            port_file,
            wake_addr: "127.0.0.1:0".to_string(),
            stop: Arc::new(AtomicBool::new(false)),
        }),
        Err(_) => {
            signal_existing(&port_file);
            AcquireOutcome::SecondarySignaled
        }
    }
}

/// Acquires the default `~/.skillweaver/` GUI single-instance lock.
pub fn acquire_or_wake_existing() -> AcquireOutcome {
    let Some(dir) = state_dir() else {
        // If home directory is unavailable, let the app run normally.
        let fallback = std::env::temp_dir().join("skillweaver-fallback");
        return acquire_in_dir(&fallback);
    };
    acquire_in_dir(&dir)
}

fn signal_existing(port_file: &Path) {
    let Ok(raw) = fs::read_to_string(port_file) else {
        return;
    };
    let Ok(port) = raw.trim().parse::<u16>() else {
        return;
    };
    let addr = format!("127.0.0.1:{port}");
    if let Ok(sock_addr) = addr.parse() {
        if let Ok(mut stream) = TcpStream::connect_timeout(&sock_addr, Duration::from_millis(500)) {
            let _ = stream.write_all(WAKE_PAYLOAD);
            let _ = stream.flush();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "skillweaver-single-inst-{tag}-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[cfg(windows)]
    #[test]
    fn second_acquire_signals_primary_wake_listener() {
        let dir = temp_dir("wake");
        let guard = match acquire_in_dir(&dir) {
            AcquireOutcome::Primary(g) => g,
            AcquireOutcome::SecondarySignaled => panic!("expected primary lock"),
        };
        let wakes = Arc::new(AtomicUsize::new(0));
        let w2 = Arc::clone(&wakes);
        guard.start_wake_listener(move || {
            w2.fetch_add(1, Ordering::SeqCst);
        });

        // Wait briefly for port file creation.
        let port_path = dir.join(WAKE_PORT_FILE_NAME);
        for _ in 0..20 {
            if port_path.exists() {
                break;
            }
            std::thread::sleep(Duration::from_millis(15));
        }

        assert!(matches!(
            acquire_in_dir(&dir),
            AcquireOutcome::SecondarySignaled
        ));
        for _ in 0..30 {
            if wakes.load(Ordering::SeqCst) > 0 {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(wakes.load(Ordering::SeqCst), 1);

        drop(guard);
        let _ = fs::remove_dir_all(&dir);
    }
}
