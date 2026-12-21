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

//! Filesystem atomicity and OS process helpers shared across modules.

use std::fmt;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

const TRANSIENT_RETRY_BACKOFFS_MS: &[u64] = &[
    5, 10, 15, 25, 40, 60, 80, 100, 120, 150, 200, 250, 300, 350, 400, 400,
];

fn is_transient_windows_fs_error(err: &std::io::Error) -> bool {
    #[cfg(windows)]
    {
        err.kind() == std::io::ErrorKind::PermissionDenied
            || matches!(err.raw_os_error(), Some(5 | 32 | 33))
    }
    #[cfg(not(windows))]
    {
        err.kind() == std::io::ErrorKind::PermissionDenied
    }
}

fn is_permanent_readonly(path: &Path) -> bool {
    if fs::metadata(path).is_ok_and(|m| m.permissions().readonly()) {
        return true;
    }
    if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        #[cfg(not(windows))]
        if fs::metadata(parent).is_ok_and(|m| m.permissions().readonly()) {
            return true;
        }
        #[cfg(windows)]
        let _ = parent;
    }
    false
}

fn format_stage_io_error(
    stage: &str,
    dest: &Path,
    attempts: usize,
    started: Instant,
    err: &std::io::Error,
) -> std::io::Error {
    let elapsed_ms = started.elapsed().as_millis();
    let dest_exists = dest.symlink_metadata().is_ok();
    let msg = format!(
        "Failed {stage} -> {}: stage={stage} attempts={attempts} elapsed_ms={elapsed_ms} os_code={:?} dest_exists={dest_exists}: {err}",
        dest.display(),
        err.raw_os_error(),
    );
    std::io::Error::new(err.kind(), msg)
}

#[cfg(windows)]
fn encode_windows_wide_path(path: &Path) -> std::io::Result<Vec<u16>> {
    use std::os::windows::ffi::OsStrExt;
    let raw_units: Vec<u16> = path.as_os_str().encode_wide().collect();
    if raw_units.contains(&0) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "Windows path contains interior NUL character",
        ));
    }

    // Win32 MoveFileExW enforces MAX_PATH (260) unless prefixed with `\\?\`.
    let candidate =
        if raw_units.len() >= 240 && !path.as_os_str().to_string_lossy().starts_with(r"\\?\") {
            if let Ok(abs) = std::path::absolute(path) {
                let abs_s = abs.to_string_lossy();
                if let Some(unc_tail) = abs_s.strip_prefix(r"\\") {
                    if !unc_tail.starts_with(r"?\") && !unc_tail.starts_with(r".\") {
                        PathBuf::from(format!(r"\\?\UNC\{unc_tail}"))
                    } else {
                        abs
                    }
                } else {
                    PathBuf::from(format!(r"\\?\{abs_s}"))
                }
            } else {
                path.to_path_buf()
            }
        } else {
            path.to_path_buf()
        };

    let mut wide: Vec<u16> = candidate.as_os_str().encode_wide().collect();
    if wide.contains(&0) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "Windows path contains interior NUL character",
        ));
    }
    wide.push(0);
    Ok(wide)
}

#[cfg(windows)]
const FILE_FLAG_WRITE_THROUGH: u32 = 0x8000_0000;
#[cfg(windows)]
const MOVEFILE_REPLACE_EXISTING: u32 = 0x0000_0001;
#[cfg(windows)]
const MOVEFILE_WRITE_THROUGH: u32 = 0x0000_0008;

#[cfg(windows)]
fn windows_file_identity(path: &Path) -> std::io::Result<(u32, u32, u32)> {
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;

    #[repr(C)]
    struct ByHandleFileInformation {
        file_attributes: u32,
        creation_time: [u32; 2],
        last_access_time: [u32; 2],
        last_write_time: [u32; 2],
        volume_serial_number: u32,
        file_size_high: u32,
        file_size_low: u32,
        number_of_links: u32,
        file_index_high: u32,
        file_index_low: u32,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetFileInformationByHandle(
            h_file: *mut std::ffi::c_void,
            lp_file_information: *mut ByHandleFileInformation,
        ) -> i32;
    }

    const FILE_READ_ATTRIBUTES: u32 = 0x0080;
    const FILE_SHARE_ALL: u32 = 1 | 2 | 4;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;

    let file = fs::OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES)
        .share_mode(FILE_SHARE_ALL)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(path)?;

    let mut info = std::mem::MaybeUninit::<ByHandleFileInformation>::uninit();
    // SAFETY: `file.as_raw_handle()` is a valid open Win32 HANDLE owned by `file`,
    // and `info` points to aligned writable `ByHandleFileInformation` stack storage.
    let ok = unsafe { GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) };
    if ok == 0 {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: `GetFileInformationByHandle` returned nonzero, initializing all fields of `info`.
    let info = unsafe { info.assume_init() };
    Ok((
        info.volume_serial_number,
        info.file_index_high,
        info.file_index_low,
    ))
}

/// Returns `true` when both existing paths refer to the same physical directory entry/inode.
pub fn is_same_file(a: &Path, b: &Path) -> std::io::Result<bool> {
    let _ = fs::symlink_metadata(a)?;
    let _ = fs::symlink_metadata(b)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let ma = fs::symlink_metadata(a)?;
        let mb = fs::symlink_metadata(b)?;
        Ok(ma.dev() == mb.dev() && ma.ino() == mb.ino())
    }
    #[cfg(windows)]
    {
        match (windows_file_identity(a), windows_file_identity(b)) {
            (Ok(id_a), Ok(id_b)) if id_a != (0, 0, 0) && id_b != (0, 0, 0) => Ok(id_a == id_b),
            _ => {
                let ca = fs::canonicalize(a)?;
                let cb = fs::canonicalize(b)?;
                Ok(ca == cb)
            }
        }
    }
    #[cfg(all(not(unix), not(windows)))]
    {
        Ok(fs::canonicalize(a)? == fs::canonicalize(b)?)
    }
}

/// Windows creation flag that suppresses spawning a visible console window.
#[cfg(windows)]
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Terminates a process (and on Windows its process tree) best-effort.
pub fn kill_process_tree(pid: u32) {
    if pid == 0 {
        return;
    }

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }

    #[cfg(not(windows))]
    {
        let _ = Command::new("kill")
            .args(["-TERM", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

/// Post-publication warnings for an atomic write whose bytes are already committed on disk.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DurablePublishOutcome {
    pub dir_sync_warning: Option<String>,
    pub cleanup_warning: Option<String>,
}

impl DurablePublishOutcome {
    /// Combines any post-publication warnings into a single human-readable message.
    pub fn combined_warning(&self) -> Option<String> {
        match (&self.dir_sync_warning, &self.cleanup_warning) {
            (Some(a), Some(b)) => Some(format!("{a}; {b}")),
            (Some(a), None) => Some(a.clone()),
            (None, Some(b)) => Some(b.clone()),
            (None, None) => None,
        }
    }
}

/// Errors returned by crash-atomic no-overwrite file creation.
#[derive(Debug)]
pub enum ExclusiveCreateError {
    AlreadyExists,
    UnsupportedPublication(std::io::Error),
    Io(std::io::Error),
}

impl fmt::Display for ExclusiveCreateError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::AlreadyExists => write!(f, "Destination file already exists"),
            Self::UnsupportedPublication(err) => {
                write!(f, "Atomic no-overwrite publication unsupported: {err}")
            }
            Self::Io(err) => write!(f, "{err}"),
        }
    }
}

impl std::error::Error for ExclusiveCreateError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::AlreadyExists => None,
            Self::UnsupportedPublication(err) | Self::Io(err) => Some(err),
        }
    }
}

#[cfg(test)]
thread_local! {
    static INJECT_DIR_SYNC_WARNING: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static INJECT_CLEANUP_WARNING: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static INJECT_UNSUPPORTED_HARDLINK: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static INJECT_POST_PUBLISH_FLUSH_ERROR: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

#[cfg(test)]
pub(crate) fn with_injected_post_publish_flush_error<T>(f: impl FnOnce() -> T) -> T {
    struct Reset;
    impl Drop for Reset {
        fn drop(&mut self) {
            INJECT_POST_PUBLISH_FLUSH_ERROR.with(|flag| flag.set(false));
        }
    }
    INJECT_POST_PUBLISH_FLUSH_ERROR.with(|flag| flag.set(true));
    let _reset = Reset;
    f()
}

#[cfg(test)]
pub(crate) fn with_injected_unsupported_hardlink<T>(f: impl FnOnce() -> T) -> T {
    struct Reset;
    impl Drop for Reset {
        fn drop(&mut self) {
            INJECT_UNSUPPORTED_HARDLINK.with(|flag| flag.set(false));
        }
    }
    INJECT_UNSUPPORTED_HARDLINK.with(|flag| flag.set(true));
    let _reset = Reset;
    f()
}

/// Removes an owned temporary file if publication exits early before completion.
#[derive(Debug)]
pub(crate) struct OwnedTempGuard {
    pub path: PathBuf,
    pub armed: bool,
}

impl Drop for OwnedTempGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = fs::remove_file(&self.path);
        }
    }
}

/// Creates a short dot-prefixed sibling temporary file exclusively with `create_new(true)`,
/// writes `bytes`, flushes, and optionally calls `sync_all` before closing the handle.
pub(crate) fn create_exclusive_sibling_temp(
    parent: &Path,
    bytes: &[u8],
    durable: bool,
) -> std::io::Result<OwnedTempGuard> {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    create_exclusive_sibling_temp_from_seq(parent, bytes, durable, &SEQ)
}

pub(crate) fn create_exclusive_sibling_temp_from_seq(
    parent: &Path,
    bytes: &[u8],
    durable: bool,
    seq_source: &AtomicU64,
) -> std::io::Result<OwnedTempGuard> {
    const MAX_TEMP_ATTEMPTS: usize = 16;
    let pid = std::process::id();

    let mut last_err = None;
    for attempt in 0..MAX_TEMP_ATTEMPTS {
        let seq = seq_source.fetch_add(1, Ordering::Relaxed);
        let tmp_name = format!(".swtmp-{pid}-{seq}-{attempt}");
        let tmp_path = if parent.as_os_str().is_empty() {
            PathBuf::from(tmp_name)
        } else {
            parent.join(tmp_name)
        };

        let file = {
            #[cfg(windows)]
            {
                use std::os::windows::fs::OpenOptionsExt;
                if durable {
                    match fs::OpenOptions::new()
                        .write(true)
                        .create_new(true)
                        .custom_flags(FILE_FLAG_WRITE_THROUGH)
                        .open(&tmp_path)
                    {
                        Ok(f) => f,
                        Err(err) if matches!(err.raw_os_error(), Some(1 | 50 | 87)) => {
                            match fs::OpenOptions::new()
                                .write(true)
                                .create_new(true)
                                .open(&tmp_path)
                            {
                                Ok(f) => f,
                                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                                    last_err = Some(e);
                                    continue;
                                }
                                Err(e) => return Err(e),
                            }
                        }
                        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                            last_err = Some(err);
                            continue;
                        }
                        Err(err) => return Err(err),
                    }
                } else {
                    match fs::OpenOptions::new()
                        .write(true)
                        .create_new(true)
                        .open(&tmp_path)
                    {
                        Ok(f) => f,
                        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                            last_err = Some(err);
                            continue;
                        }
                        Err(err) => return Err(err),
                    }
                }
            }
            #[cfg(not(windows))]
            {
                match fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&tmp_path)
                {
                    Ok(f) => f,
                    Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                        last_err = Some(err);
                        continue;
                    }
                    Err(err) => return Err(err),
                }
            }
        };

        // Arm cleanup only after `create_new(true)` proves we own this temp file.
        let mut guard = OwnedTempGuard {
            path: tmp_path,
            armed: true,
        };
        let mut file = file;
        let write_res = (|| -> std::io::Result<()> {
            file.write_all(bytes)?;
            file.flush()?;
            if durable {
                file.sync_all()?;
            }
            Ok(())
        })();
        drop(file);
        if let Err(err) = write_res {
            drop(guard);
            return Err(err);
        }
        guard.armed = true;
        return Ok(guard);
    }

    Err(last_err.unwrap_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::AlreadyExists,
            "Exhausted exclusive temporary file name attempts",
        )
    }))
}

pub(crate) fn sync_parent_dir(path: &Path) -> Result<(), String> {
    #[cfg(test)]
    if INJECT_DIR_SYNC_WARNING.with(|flag| flag.get())
        || INJECT_POST_PUBLISH_FLUSH_ERROR.with(|flag| flag.get())
    {
        return Err("Directory sync failed (injected)".to_string());
    }

    #[cfg(unix)]
    {
        let parent = path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        let dir = fs::File::open(parent).map_err(|e| format!("Directory open failed: {e}"))?;
        dir.sync_all()
            .map_err(|e| format!("Directory sync failed: {e}"))?;
    }

    #[cfg(not(unix))]
    let _ = path;

    Ok(())
}

fn remove_staged_temp_best_effort(tmp_path: &Path) -> Option<String> {
    #[cfg(test)]
    if INJECT_CLEANUP_WARNING.with(|flag| flag.get()) {
        return Some(format!(
            "Temporary file cleanup failed for {} (injected)",
            tmp_path.display()
        ));
    }

    let started = Instant::now();
    for (idx, delay_ms) in TRANSIENT_RETRY_BACKOFFS_MS
        .iter()
        .copied()
        .chain(std::iter::once(0))
        .enumerate()
    {
        match fs::remove_file(tmp_path) {
            Ok(()) => return None,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return None,
            Err(err)
                if is_transient_windows_fs_error(&err)
                    && idx < TRANSIENT_RETRY_BACKOFFS_MS.len()
                    && !is_permanent_readonly(tmp_path) =>
            {
                std::thread::sleep(Duration::from_millis(delay_ms));
            }
            Err(err) => {
                return Some(
                    format_stage_io_error("cleanup", tmp_path, idx + 1, started, &err).to_string(),
                );
            }
        }
    }
    None
}

pub fn rename_with_transient_retry(from: &Path, to: &Path) -> std::io::Result<()> {
    let started = Instant::now();
    for (idx, delay_ms) in TRANSIENT_RETRY_BACKOFFS_MS
        .iter()
        .copied()
        .chain(std::iter::once(0))
        .enumerate()
    {
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(err)
                if is_transient_windows_fs_error(&err)
                    && idx < TRANSIENT_RETRY_BACKOFFS_MS.len()
                    && !is_permanent_readonly(to) =>
            {
                std::thread::sleep(Duration::from_millis(delay_ms));
            }
            Err(err) => {
                return Err(format_stage_io_error("rename", to, idx + 1, started, &err));
            }
        }
    }
    unreachable!()
}

#[cfg(windows)]
fn move_file_ex_w(from: &Path, to: &Path, flags: u32) -> std::io::Result<()> {
    #[link(name = "kernel32")]
    extern "system" {
        fn MoveFileExW(
            lp_existing_file_name: *const u16,
            lp_new_file_name: *const u16,
            dw_flags: u32,
        ) -> i32;
    }

    let from_w = encode_windows_wide_path(from)?;
    let to_w = encode_windows_wide_path(to)?;
    // SAFETY: `from_w` and `to_w` are validated NUL-terminated UTF-16 buffers valid for the
    // duration of this synchronous Win32 `MoveFileExW` call.
    let ok = unsafe { MoveFileExW(from_w.as_ptr(), to_w.as_ptr(), flags) };
    if ok != 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(windows)]
fn native_rename_replace_durable_once(from: &Path, to: &Path) -> std::io::Result<Option<String>> {
    match move_file_ex_w(from, to, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH) {
        Ok(()) => Ok(None),
        Err(err) if matches!(err.raw_os_error(), Some(1 | 50 | 87)) => {
            move_file_ex_w(from, to, MOVEFILE_REPLACE_EXISTING)?;
            Ok(Some(
                "Atomic replace write-through unsupported on filesystem; published without write-through"
                    .to_string(),
            ))
        }
        Err(err) => Err(err),
    }
}

#[cfg(windows)]
fn rename_replace_durable_with_transient_retry(
    from: &Path,
    to: &Path,
) -> std::io::Result<Option<String>> {
    let started = Instant::now();
    for (idx, delay_ms) in TRANSIENT_RETRY_BACKOFFS_MS
        .iter()
        .copied()
        .chain(std::iter::once(0))
        .enumerate()
    {
        match native_rename_replace_durable_once(from, to) {
            Ok(warn) => return Ok(warn),
            Err(err)
                if is_transient_windows_fs_error(&err)
                    && idx < TRANSIENT_RETRY_BACKOFFS_MS.len()
                    && !is_permanent_readonly(to) =>
            {
                std::thread::sleep(Duration::from_millis(delay_ms));
            }
            Err(err) => {
                return Err(format_stage_io_error("rename", to, idx + 1, started, &err));
            }
        }
    }
    unreachable!()
}

pub(crate) enum PreAttemptCheck<E> {
    Ok,
    RetryTransient(std::io::Error),
    Abort(E),
}

pub(crate) enum CheckedPublishError<E> {
    Check(E),
    Io(std::io::Error),
}

pub(crate) fn is_transient_fs_error(err: &std::io::Error) -> bool {
    is_transient_windows_fs_error(err)
}

pub(crate) fn publish_staged_temp_durable_checked<E, C>(
    guard: &mut OwnedTempGuard,
    dest: &Path,
    durable: bool,
    mut pre_attempt_check: C,
    mut on_transient_retry: Option<&mut dyn FnMut(usize)>,
) -> Result<DurablePublishOutcome, CheckedPublishError<E>>
where
    C: FnMut() -> PreAttemptCheck<E>,
{
    let started = Instant::now();
    for (idx, delay_ms) in TRANSIENT_RETRY_BACKOFFS_MS
        .iter()
        .copied()
        .chain(std::iter::once(0))
        .enumerate()
    {
        // Re-verify expected destination revision before the initial publish attempt
        // and again after every transient backoff so a competing external write or
        // deletion during retry is never overwritten. Note: for writers outside the
        // Skillweaver vault lock, a narrow OS-level TOCTOU window still remains
        // between this check and the final Win32 `MoveFileExW` / POSIX `rename` call.
        match pre_attempt_check() {
            PreAttemptCheck::Ok => {}
            PreAttemptCheck::Abort(check_err) => {
                return Err(CheckedPublishError::Check(check_err));
            }
            PreAttemptCheck::RetryTransient(err) => {
                if idx < TRANSIENT_RETRY_BACKOFFS_MS.len() && !is_permanent_readonly(dest) {
                    if let Some(hook) = on_transient_retry.as_deref_mut() {
                        hook(idx);
                    }
                    std::thread::sleep(Duration::from_millis(delay_ms));
                    continue;
                }
                return Err(CheckedPublishError::Io(format_stage_io_error(
                    "check",
                    dest,
                    idx + 1,
                    started,
                    &err,
                )));
            }
        }

        let rename_res: std::io::Result<Option<String>> = if durable {
            #[cfg(windows)]
            {
                native_rename_replace_durable_once(&guard.path, dest)
            }
            #[cfg(not(windows))]
            {
                fs::rename(&guard.path, dest).map(|()| None)
            }
        } else {
            fs::rename(&guard.path, dest).map(|()| None)
        };

        match rename_res {
            Ok(wt_warning) => {
                guard.armed = false;
                let mut warnings = Vec::new();
                if let Some(w) = wt_warning {
                    warnings.push(w);
                }
                if durable {
                    if let Err(w) = sync_parent_dir(dest) {
                        warnings.push(w);
                    }
                }
                let dir_sync_warning = (!warnings.is_empty()).then(|| warnings.join("; "));
                return Ok(DurablePublishOutcome {
                    dir_sync_warning,
                    cleanup_warning: None,
                });
            }
            Err(err)
                if is_transient_windows_fs_error(&err)
                    && idx < TRANSIENT_RETRY_BACKOFFS_MS.len()
                    && !is_permanent_readonly(dest) =>
            {
                if let Some(hook) = on_transient_retry.as_deref_mut() {
                    hook(idx);
                }
                std::thread::sleep(Duration::from_millis(delay_ms));
            }
            Err(err) => {
                return Err(CheckedPublishError::Io(format_stage_io_error(
                    "rename",
                    dest,
                    idx + 1,
                    started,
                    &err,
                )));
            }
        }
    }
    unreachable!()
}

pub(crate) fn write_atomic_durable_checked<E, C>(
    path: &Path,
    bytes: &[u8],
    pre_attempt_check: C,
    on_transient_retry: Option<&mut dyn FnMut(usize)>,
) -> Result<DurablePublishOutcome, CheckedPublishError<E>>
where
    C: FnMut() -> PreAttemptCheck<E>,
{
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    if parent != Path::new(".") {
        fs::create_dir_all(parent).map_err(CheckedPublishError::Io)?;
    }

    let mut guard =
        create_exclusive_sibling_temp(parent, bytes, true).map_err(CheckedPublishError::Io)?;
    publish_staged_temp_durable_checked(
        &mut guard,
        path,
        true,
        pre_attempt_check,
        on_transient_retry,
    )
}

pub(crate) fn publish_staged_temp_durable(
    guard: &mut OwnedTempGuard,
    dest: &Path,
    durable: bool,
) -> std::io::Result<DurablePublishOutcome> {
    let mut warnings = Vec::new();
    if durable {
        #[cfg(windows)]
        {
            if let Some(w) = rename_replace_durable_with_transient_retry(&guard.path, dest)? {
                warnings.push(w);
            }
        }
        #[cfg(not(windows))]
        {
            rename_with_transient_retry(&guard.path, dest)?;
        }
    } else {
        rename_with_transient_retry(&guard.path, dest)?;
    }
    guard.armed = false;
    if durable {
        if let Err(w) = sync_parent_dir(dest) {
            warnings.push(w);
        }
    }
    let dir_sync_warning = (!warnings.is_empty()).then(|| warnings.join("; "));
    Ok(DurablePublishOutcome {
        dir_sync_warning,
        cleanup_warning: None,
    })
}

#[cfg(windows)]
fn native_rename_no_replace_once(
    from: &Path,
    to: &Path,
) -> Result<Option<String>, ExclusiveCreateError> {
    let map_err = |err: std::io::Error| match err.raw_os_error() {
        Some(80 | 183) => ExclusiveCreateError::AlreadyExists,
        Some(1 | 17 | 50) => ExclusiveCreateError::UnsupportedPublication(err),
        _ => ExclusiveCreateError::Io(err),
    };

    match move_file_ex_w(from, to, MOVEFILE_WRITE_THROUGH) {
        Ok(()) => Ok(None),
        Err(err) if matches!(err.raw_os_error(), Some(1 | 50 | 87)) => {
            match move_file_ex_w(from, to, 0) {
                Ok(()) => Ok(Some(
                    "Atomic no-replace write-through unsupported on filesystem; published without write-through"
                        .to_string(),
                )),
                Err(fallback_err) => Err(map_err(fallback_err)),
            }
        }
        Err(err) => Err(map_err(err)),
    }
}

#[cfg(target_os = "linux")]
fn native_rename_no_replace_once(
    from: &Path,
    to: &Path,
) -> Result<Option<String>, ExclusiveCreateError> {
    use std::ffi::{c_char, CString};
    use std::os::unix::ffi::OsStrExt;

    const AT_FDCWD: i32 = -100;
    const RENAME_NOREPLACE: u32 = 1;

    extern "C" {
        fn renameat2(
            olddirfd: i32,
            oldpath: *const c_char,
            newdirfd: i32,
            newpath: *const c_char,
            flags: u32,
        ) -> i32;
    }

    let c_from = CString::new(from.as_os_str().as_bytes()).map_err(|e| {
        ExclusiveCreateError::Io(std::io::Error::new(std::io::ErrorKind::InvalidInput, e))
    })?;
    let c_to = CString::new(to.as_os_str().as_bytes()).map_err(|e| {
        ExclusiveCreateError::Io(std::io::Error::new(std::io::ErrorKind::InvalidInput, e))
    })?;
    // SAFETY: `c_from` and `c_to` are valid nul-terminated C strings passed synchronously to `renameat2`.
    let rc = unsafe {
        renameat2(
            AT_FDCWD,
            c_from.as_ptr(),
            AT_FDCWD,
            c_to.as_ptr(),
            RENAME_NOREPLACE,
        )
    };
    if rc == 0 {
        return Ok(None);
    }
    let err = std::io::Error::last_os_error();
    match err.raw_os_error() {
        Some(17) => Err(ExclusiveCreateError::AlreadyExists),
        Some(18 | 22 | 38 | 95) => Err(ExclusiveCreateError::UnsupportedPublication(err)),
        _ => Err(ExclusiveCreateError::Io(err)),
    }
}

#[cfg(target_os = "macos")]
fn native_rename_no_replace_once(
    from: &Path,
    to: &Path,
) -> Result<Option<String>, ExclusiveCreateError> {
    use std::ffi::{c_char, CString};
    use std::os::unix::ffi::OsStrExt;

    const RENAME_EXCL: u32 = 0x0000_0004;

    extern "C" {
        fn renamex_np(from: *const c_char, to: *const c_char, flags: u32) -> i32;
    }

    let c_from = CString::new(from.as_os_str().as_bytes()).map_err(|e| {
        ExclusiveCreateError::Io(std::io::Error::new(std::io::ErrorKind::InvalidInput, e))
    })?;
    let c_to = CString::new(to.as_os_str().as_bytes()).map_err(|e| {
        ExclusiveCreateError::Io(std::io::Error::new(std::io::ErrorKind::InvalidInput, e))
    })?;
    // SAFETY: `c_from` and `c_to` are valid nul-terminated C strings passed synchronously to `renamex_np`.
    let rc = unsafe { renamex_np(c_from.as_ptr(), c_to.as_ptr(), RENAME_EXCL) };
    if rc == 0 {
        return Ok(None);
    }
    let err = std::io::Error::last_os_error();
    match err.raw_os_error() {
        Some(17) => Err(ExclusiveCreateError::AlreadyExists),
        Some(18 | 22 | 45 | 78) => Err(ExclusiveCreateError::UnsupportedPublication(err)),
        _ => Err(ExclusiveCreateError::Io(err)),
    }
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
fn native_rename_no_replace_once(
    _from: &Path,
    _to: &Path,
) -> Result<Option<String>, ExclusiveCreateError> {
    Err(ExclusiveCreateError::UnsupportedPublication(
        std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "Atomic no-replace rename is not supported on this platform",
        ),
    ))
}

/// Atomically moves `from` to `to` using an OS no-replace rename syscall without ever
/// overwriting an existing destination or unlinking `from`/`to` by pathname.
pub fn rename_no_replace(
    from: &Path,
    to: &Path,
) -> Result<DurablePublishOutcome, ExclusiveCreateError> {
    if to.symlink_metadata().is_ok() {
        return Err(ExclusiveCreateError::AlreadyExists);
    }

    #[cfg(test)]
    if INJECT_UNSUPPORTED_HARDLINK.with(|flag| flag.get()) {
        return Err(ExclusiveCreateError::UnsupportedPublication(
            std::io::Error::new(
                std::io::ErrorKind::Unsupported,
                "atomic no-replace rename disabled (injected)",
            ),
        ));
    }

    let to_parent = to
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let from_parent = from
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));

    let started = Instant::now();
    let mut attempt = 0usize;
    loop {
        match native_rename_no_replace_once(from, to) {
            Ok(wt_warning) => {
                let mut sync_warnings = Vec::new();
                if let Some(w) = wt_warning {
                    sync_warnings.push(w);
                }
                if let Err(w) = sync_parent_dir(to) {
                    sync_warnings.push(w);
                }
                if to_parent != from_parent {
                    if let Err(w) = sync_parent_dir(from) {
                        sync_warnings.push(w);
                    }
                }
                let dir_sync_warning =
                    (!sync_warnings.is_empty()).then(|| sync_warnings.join("; "));
                return Ok(DurablePublishOutcome {
                    dir_sync_warning,
                    cleanup_warning: None,
                });
            }
            Err(ExclusiveCreateError::AlreadyExists) => {
                return Err(ExclusiveCreateError::AlreadyExists);
            }
            Err(ExclusiveCreateError::UnsupportedPublication(err)) => {
                return Err(ExclusiveCreateError::UnsupportedPublication(err));
            }
            Err(ExclusiveCreateError::Io(err)) => {
                if err.kind() == std::io::ErrorKind::AlreadyExists || to.symlink_metadata().is_ok()
                {
                    return Err(ExclusiveCreateError::AlreadyExists);
                }
                if is_transient_windows_fs_error(&err)
                    && attempt < TRANSIENT_RETRY_BACKOFFS_MS.len()
                    && !is_permanent_readonly(from)
                    && !is_permanent_readonly(to)
                {
                    std::thread::sleep(Duration::from_millis(TRANSIENT_RETRY_BACKOFFS_MS[attempt]));
                    attempt += 1;
                    continue;
                }
                return Err(ExclusiveCreateError::Io(format_stage_io_error(
                    "rename_no_replace",
                    to,
                    attempt + 1,
                    started,
                    &err,
                )));
            }
        }
    }
}

/// Safely performs a case-only rename where `from` and `to` resolve to the same physical
/// filesystem object, refusing to overwrite if `to` becomes a different object across retries.
pub fn rename_case_only_safe(
    from: &Path,
    to: &Path,
) -> Result<DurablePublishOutcome, ExclusiveCreateError> {
    let started = Instant::now();
    for (idx, delay_ms) in TRANSIENT_RETRY_BACKOFFS_MS
        .iter()
        .copied()
        .chain(std::iter::once(0))
        .enumerate()
    {
        match is_same_file(from, to) {
            Ok(true) => {}
            Ok(false) => return Err(ExclusiveCreateError::AlreadyExists),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                if from.symlink_metadata().is_ok() && to.symlink_metadata().is_err() {
                    return rename_no_replace(from, to);
                }
                return Err(ExclusiveCreateError::Io(err));
            }
            Err(err) => return Err(ExclusiveCreateError::Io(err)),
        }

        let rename_res: std::io::Result<Option<String>> = {
            #[cfg(windows)]
            {
                native_rename_replace_durable_once(from, to)
            }
            #[cfg(not(windows))]
            {
                fs::rename(from, to).map(|()| None)
            }
        };

        match rename_res {
            Ok(wt_warning) => {
                let mut sync_warnings = Vec::new();
                if let Some(w) = wt_warning {
                    sync_warnings.push(w);
                }
                if let Err(w) = sync_parent_dir(to) {
                    sync_warnings.push(w);
                }
                let dir_sync_warning =
                    (!sync_warnings.is_empty()).then(|| sync_warnings.join("; "));
                return Ok(DurablePublishOutcome {
                    dir_sync_warning,
                    cleanup_warning: None,
                });
            }
            Err(err)
                if is_transient_windows_fs_error(&err)
                    && idx < TRANSIENT_RETRY_BACKOFFS_MS.len()
                    && !is_permanent_readonly(from)
                    && !is_permanent_readonly(to) =>
            {
                std::thread::sleep(Duration::from_millis(delay_ms));
            }
            Err(err) => {
                return Err(ExclusiveCreateError::Io(format_stage_io_error(
                    "rename",
                    to,
                    idx + 1,
                    started,
                    &err,
                )));
            }
        }
    }
    unreachable!()
}

fn is_unsupported_hard_link_error(err: &std::io::Error) -> bool {
    if matches!(
        err.kind(),
        std::io::ErrorKind::Unsupported | std::io::ErrorKind::CrossesDevices
    ) {
        return true;
    }
    #[cfg(windows)]
    if matches!(err.raw_os_error(), Some(1 | 50 | 17)) {
        return true;
    }
    #[cfg(target_os = "linux")]
    if matches!(err.raw_os_error(), Some(95 | 38 | 18 | 31)) {
        return true;
    }
    #[cfg(target_os = "macos")]
    if matches!(err.raw_os_error(), Some(45 | 78 | 18 | 31)) {
        return true;
    }
    false
}

/// Atomically writes `bytes` to `path` via an exclusive dot-prefixed sibling temporary
/// file and `rename`, retrying transient Windows `PermissionDenied` lock errors.
fn write_atomic_impl(
    path: &Path,
    bytes: &[u8],
    durable: bool,
) -> std::io::Result<DurablePublishOutcome> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    if parent != Path::new(".") {
        fs::create_dir_all(parent)?;
    }

    let mut guard = create_exclusive_sibling_temp(parent, bytes, durable)?;
    publish_staged_temp_durable(&mut guard, path, durable)
}

/// Atomically writes `bytes` to `path` via a dot-prefixed sibling temporary
/// file and `rename` (fast path for rebuildable caches).
pub fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    write_atomic_impl(path, bytes, false).map(|_| ())
}

/// Atomically writes `bytes` to `path` with `sync_all` before rename and reports
/// any post-publication directory-sync warning separately from pre-publication errors.
pub fn write_atomic_durable_detailed(
    path: &Path,
    bytes: &[u8],
) -> std::io::Result<DurablePublishOutcome> {
    write_atomic_impl(path, bytes, true)
}

/// Atomically writes `bytes` to `path` with `sync_all` (`FlushFileBuffers` on Windows)
/// before rename so notes and sidecars are crash-safe.
pub fn write_atomic_durable(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    write_atomic_durable_detailed(path, bytes).map(|_| ())
}

/// Stages `bytes` into an exclusive, synced sibling temporary file and atomically
/// replaces `path`, invoking `on_stage` before (`"before_publish"`) and after
/// (`"after_publish"`) publication for crash testing.
#[doc(hidden)]
pub fn write_atomic_durable_with_stage_hook<F>(
    path: &Path,
    bytes: &[u8],
    mut on_stage: F,
) -> std::io::Result<DurablePublishOutcome>
where
    F: FnMut(&str),
{
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    if parent != Path::new(".") {
        fs::create_dir_all(parent)?;
    }

    let mut guard = create_exclusive_sibling_temp(parent, bytes, true)?;
    on_stage("before_publish");
    let outcome = publish_staged_temp_durable(&mut guard, path, true)?;
    on_stage("after_publish");
    Ok(outcome)
}

/// Stages `bytes` into an exclusive, synced sibling temporary file and atomically
/// publishes `path` without overwriting an existing file, invoking `on_stage` before
/// (`"before_publish"`) and after (`"after_publish"`) publication for crash testing.
#[doc(hidden)]
pub fn create_file_atomic_durable_with_stage_hook<F>(
    path: &Path,
    bytes: &[u8],
    mut on_stage: F,
) -> Result<DurablePublishOutcome, ExclusiveCreateError>
where
    F: FnMut(&str),
{
    if path.symlink_metadata().is_ok() {
        return Err(ExclusiveCreateError::AlreadyExists);
    }

    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    if parent != Path::new(".") {
        fs::create_dir_all(parent).map_err(ExclusiveCreateError::Io)?;
    }

    let mut guard =
        create_exclusive_sibling_temp(parent, bytes, true).map_err(ExclusiveCreateError::Io)?;

    on_stage("before_publish");

    #[cfg(test)]
    if INJECT_UNSUPPORTED_HARDLINK.with(|flag| flag.get()) {
        return Err(ExclusiveCreateError::UnsupportedPublication(
            std::io::Error::new(
                std::io::ErrorKind::Unsupported,
                "hard links disabled (injected)",
            ),
        ));
    }

    let started = Instant::now();
    let mut attempt = 0usize;
    loop {
        match fs::hard_link(&guard.path, path) {
            Ok(()) => {
                // Destination now holds the complete durable body. Disarm cleanup of destination
                // and remove the temporary link explicitly while surfacing any non-fatal warnings.
                guard.armed = false;
                on_stage("after_publish");
                let cleanup_warning = remove_staged_temp_best_effort(&guard.path);
                let dir_sync_warning = sync_parent_dir(path).err();
                return Ok(DurablePublishOutcome {
                    dir_sync_warning,
                    cleanup_warning,
                });
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                return Err(ExclusiveCreateError::AlreadyExists);
            }
            Err(err) if is_unsupported_hard_link_error(&err) => {
                return Err(ExclusiveCreateError::UnsupportedPublication(err));
            }
            Err(err)
                if is_transient_windows_fs_error(&err)
                    && attempt < TRANSIENT_RETRY_BACKOFFS_MS.len()
                    && !is_permanent_readonly(path) =>
            {
                std::thread::sleep(Duration::from_millis(TRANSIENT_RETRY_BACKOFFS_MS[attempt]));
                attempt += 1;
            }
            Err(err) => {
                return Err(ExclusiveCreateError::Io(format_stage_io_error(
                    "hard_link",
                    path,
                    attempt + 1,
                    started,
                    &err,
                )));
            }
        }
    }
}

/// Stages `bytes` into an exclusive, synced sibling temporary file and atomically
/// publishes `path` without overwriting an existing destination.
pub fn create_file_atomic_durable(
    path: &Path,
    bytes: &[u8],
) -> Result<DurablePublishOutcome, ExclusiveCreateError> {
    create_file_atomic_durable_with_stage_hook(path, bytes, |_| {})
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unique_test_dir(tag: &str) -> std::path::PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        std::env::temp_dir().join(format!(
            "skillweaver_fs_util_{tag}_{}_{nanos}",
            std::process::id()
        ))
    }

    #[test]
    fn write_atomic_creates_overwrites_and_cleans_temp() {
        let dir = unique_test_dir("atomic");
        let target = dir.join("nested").join("note.md");

        write_atomic(&target, b"first version").unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "first version");

        write_atomic(&target, b"second version").unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "second version");

        let leftovers: Vec<_> = fs::read_dir(target.parent().unwrap())
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|name| name.contains(".swtmp-"))
            .collect();
        assert!(leftovers.is_empty(), "leftover temp files: {leftovers:?}");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_atomic_durable_creates_overwrites_and_cleans_temp() {
        let dir = unique_test_dir("durable");
        let target = dir.join("nested").join("note.md");

        write_atomic_durable(&target, b"durable first").unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "durable first");

        write_atomic_durable(&target, b"durable second").unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "durable second");

        let leftovers: Vec<_> = fs::read_dir(target.parent().unwrap())
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|name| name.contains(".swtmp-"))
            .collect();
        assert!(leftovers.is_empty(), "leftover temp files: {leftovers:?}");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn temp_cleanup_guard_removes_file_when_armed() {
        let dir = unique_test_dir("guard");
        fs::create_dir_all(&dir).unwrap();
        let tmp = dir.join(".orphan.swtmp-0");
        fs::write(&tmp, b"partial").unwrap();

        {
            let _guard = OwnedTempGuard {
                path: tmp.clone(),
                armed: true,
            };
        }
        assert!(!tmp.exists());

        let kept = dir.join(".kept.swtmp-1");
        fs::write(&kept, b"committed").unwrap();
        {
            let _guard = OwnedTempGuard {
                path: kept.clone(),
                armed: false,
            };
        }
        assert!(kept.exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_atomic_durable_succeeds_for_252_char_filename() {
        let dir = unique_test_dir("long_name");
        let long_name = format!("{}.md", "a".repeat(249));
        assert_eq!(long_name.len(), 252);
        let target = dir.join(&long_name);

        write_atomic_durable(&target, b"long filename body").unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "long filename body");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn create_file_atomic_durable_refuses_overwrite_and_races_cleanly() {
        use std::sync::{Arc, Barrier};

        let dir = unique_test_dir("exclusive_create");
        fs::create_dir_all(&dir).unwrap();

        // Pre-existing file must never be overwritten.
        let existing = dir.join("existing.md");
        fs::write(&existing, b"original body").unwrap();
        let err = create_file_atomic_durable(&existing, b"new body").unwrap_err();
        assert!(matches!(err, ExclusiveCreateError::AlreadyExists));
        assert_eq!(fs::read_to_string(&existing).unwrap(), "original body");

        // 8 concurrent writers racing on the same target path: exactly one wins.
        let target = dir.join("race.md");
        let barrier = Arc::new(Barrier::new(8));
        let handles: Vec<_> = (0..8)
            .map(|idx| {
                let b = Arc::clone(&barrier);
                let p = target.clone();
                std::thread::spawn(move || {
                    b.wait();
                    let body = format!("writer-{idx}");
                    create_file_atomic_durable(&p, body.as_bytes()).map(|_| body)
                })
            })
            .collect();

        let mut winners = Vec::new();
        let mut already_exists = 0usize;
        for h in handles {
            match h.join().unwrap() {
                Ok(body) => winners.push(body),
                Err(ExclusiveCreateError::AlreadyExists) => already_exists += 1,
                Err(other) => panic!("unexpected error: {other}"),
            }
        }
        assert_eq!(winners.len(), 1);
        assert_eq!(already_exists, 7);
        assert_eq!(fs::read_to_string(&target).unwrap(), winners[0]);

        // 252-char filename creation also works and leaves no temp files.
        let long_name = format!("{}.md", "b".repeat(249));
        let long_target = dir.join(&long_name);
        create_file_atomic_durable(&long_target, b"long exclusive body").unwrap();
        assert_eq!(
            fs::read_to_string(&long_target).unwrap(),
            "long exclusive body"
        );

        let leftovers: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|name| name.contains(".swtmp-"))
            .collect();
        assert!(leftovers.is_empty(), "leftover temp files: {leftovers:?}");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn create_file_atomic_durable_surfaces_warnings_and_unsupported_publication() {
        let dir = unique_test_dir("faults");
        fs::create_dir_all(&dir).unwrap();

        // Directory-sync and cleanup warnings still report Ok with committed destination.
        let warn_target = dir.join("warn.md");
        INJECT_DIR_SYNC_WARNING.with(|f| f.set(true));
        INJECT_CLEANUP_WARNING.with(|f| f.set(true));
        let outcome = create_file_atomic_durable(&warn_target, b"committed body").unwrap();
        INJECT_DIR_SYNC_WARNING.with(|f| f.set(false));
        INJECT_CLEANUP_WARNING.with(|f| f.set(false));
        assert!(outcome.dir_sync_warning.is_some());
        assert!(outcome.cleanup_warning.is_some());
        assert!(outcome.combined_warning().is_some());
        assert_eq!(fs::read_to_string(&warn_target).unwrap(), "committed body");

        // Unsupported publication cleans up temp file and leaves destination absent.
        let unsup_target = dir.join("unsupported.md");
        INJECT_UNSUPPORTED_HARDLINK.with(|f| f.set(true));
        let err = create_file_atomic_durable(&unsup_target, b"should not land").unwrap_err();
        INJECT_UNSUPPORTED_HARDLINK.with(|f| f.set(false));
        assert!(matches!(
            err,
            ExclusiveCreateError::UnsupportedPublication(_)
        ));
        assert!(!unsup_target.exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn exclusive_temp_collision_does_not_delete_existing_temp_file() {
        let dir = unique_test_dir("tmp_collision");
        fs::create_dir_all(&dir).unwrap();
        let pid = std::process::id();
        // Pre-seed several candidate names to prove create_new never overwrites or removes them.
        let mut seeded = Vec::new();
        for seq in 0..32u64 {
            let p = dir.join(format!(".swtmp-{pid}-{seq}-0"));
            fs::write(&p, b"foreign temp").unwrap();
            seeded.push(p);
        }

        let guard = create_exclusive_sibling_temp(&dir, b"our bytes", false).unwrap();
        assert_eq!(fs::read(&guard.path).unwrap(), b"our bytes");
        for p in &seeded {
            assert_eq!(fs::read(p).unwrap(), b"foreign temp");
        }
        drop(guard);
        for p in &seeded {
            assert_eq!(fs::read(p).unwrap(), b"foreign temp");
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn exclusive_temp_retries_first_collision_and_fails_cleanly_on_exhaustion() {
        let dir = unique_test_dir("tmp_real_collision");
        fs::create_dir_all(&dir).unwrap();
        let pid = std::process::id();

        // Force a real collision on attempt=0 (seq=0, attempt=0) -> retry succeeds at seq=1, attempt=1.
        let collided = dir.join(format!(".swtmp-{pid}-0-0"));
        fs::write(&collided, b"foreign first").unwrap();
        let seq_retry = AtomicU64::new(0);
        let guard =
            create_exclusive_sibling_temp_from_seq(&dir, b"second attempt", false, &seq_retry)
                .unwrap();
        assert_eq!(seq_retry.load(Ordering::Relaxed), 2);
        assert!(guard
            .path
            .file_name()
            .unwrap()
            .to_string_lossy()
            .ends_with("-1-1"));
        assert_eq!(fs::read(&collided).unwrap(), b"foreign first");
        drop(guard);

        // Exhaust all 16 attempts: every foreign temp remains untouched and AlreadyExists is returned.
        let exhaust_dir = unique_test_dir("tmp_exhaust");
        fs::create_dir_all(&exhaust_dir).unwrap();
        let mut all_seeded = Vec::new();
        for idx in 0..16u64 {
            let p = exhaust_dir.join(format!(".swtmp-{pid}-{idx}-{idx}"));
            fs::write(&p, b"keep foreign").unwrap();
            all_seeded.push(p);
        }
        let seq_exhaust = AtomicU64::new(0);
        let err =
            create_exclusive_sibling_temp_from_seq(&exhaust_dir, b"blocked", false, &seq_exhaust)
                .unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::AlreadyExists);
        for p in &all_seeded {
            assert_eq!(fs::read(p).unwrap(), b"keep foreign");
        }

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&exhaust_dir);
    }

    #[test]
    fn rename_no_replace_refuses_overwrite_and_permanent_readonly_fails_fast() {
        let dir = unique_test_dir("no_replace_and_readonly");
        fs::create_dir_all(&dir).unwrap();

        let src = dir.join("src.md");
        let existing = dir.join("existing.md");
        fs::write(&src, b"source").unwrap();
        fs::write(&existing, b"existing").unwrap();

        let err = rename_no_replace(&src, &existing).unwrap_err();
        assert!(matches!(err, ExclusiveCreateError::AlreadyExists));
        assert_eq!(fs::read_to_string(&src).unwrap(), "source");
        assert_eq!(fs::read_to_string(&existing).unwrap(), "existing");

        let moved = dir.join("moved.md");
        rename_no_replace(&src, &moved).unwrap();
        assert!(!src.exists());
        assert_eq!(fs::read_to_string(&moved).unwrap(), "source");
        assert!(is_same_file(&moved, &moved).unwrap());

        let hardlink_alias = dir.join("moved-hardlink.md");
        if fs::hard_link(&moved, &hardlink_alias).is_ok() {
            assert!(
                is_same_file(&moved, &hardlink_alias).unwrap(),
                "is_same_file must recognize two hard links to the same file"
            );
            assert!(!is_same_file(&moved, &existing).unwrap());
            let _ = fs::remove_file(&hardlink_alias);
        }

        let unsup_src = dir.join("unsup-src.md");
        let unsup_dst = dir.join("unsup-dst.md");
        fs::write(&unsup_src, b"keep-unsup").unwrap();
        let unsup_err = with_injected_unsupported_hardlink(|| {
            rename_no_replace(&unsup_src, &unsup_dst).unwrap_err()
        });
        assert!(matches!(
            unsup_err,
            ExclusiveCreateError::UnsupportedPublication(_)
        ));
        assert_eq!(fs::read_to_string(&unsup_src).unwrap(), "keep-unsup");
        assert!(!unsup_dst.exists());

        // Permanent read-only destination fails without multi-hundred-millisecond retry delays.
        let ro = dir.join("ro.md");
        fs::write(&ro, b"initial ro").unwrap();
        let mut perms = fs::metadata(&ro).unwrap().permissions();
        perms.set_readonly(true);
        fs::set_permissions(&ro, perms).unwrap();
        #[cfg(windows)]
        {
            let t = Instant::now();
            let err = write_atomic_durable(&ro, b"new ro").unwrap_err();
            assert!(t.elapsed() < Duration::from_millis(250));
            assert!(err.to_string().contains("stage=rename"));
            assert!(err.to_string().contains("attempts=1"));
        }
        let mut reset = fs::metadata(&ro).unwrap().permissions();
        #[allow(clippy::permissions_set_readonly_false)]
        reset.set_readonly(false);
        let _ = fs::set_permissions(&ro, reset);

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn windows_wide_path_rejects_interior_nul_and_injects_post_publish_flush_warning() {
        use std::ffi::OsString;
        use std::os::windows::ffi::OsStringExt;

        let bad_os = OsString::from_wide(&[b'C' as u16, b':' as u16, 0, b'a' as u16]);
        let bad_path = PathBuf::from(bad_os);
        let err = encode_windows_wide_path(&bad_path).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::InvalidInput);

        let dir = unique_test_dir("post_pub_flush");
        fs::create_dir_all(&dir).unwrap();
        let target = dir.join("note.md");
        fs::write(&target, b"initial").unwrap();
        let outcome = with_injected_post_publish_flush_error(|| {
            write_atomic_durable_detailed(&target, b"committed after warn").unwrap()
        });
        assert!(outcome.dir_sync_warning.is_some());
        assert_eq!(fs::read_to_string(&target).unwrap(), "committed after warn");

        let _ = fs::remove_dir_all(&dir);
    }
}
