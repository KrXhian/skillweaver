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

use super::assets::invalidate_asset_index;
use super::cache::{
    invalidate_vault_cache, invalidate_vault_cache_entry, invalidate_vault_structure_and_entry,
};
use super::history::{
    acquire_vault_write_lock, begin_journal_op_locked, capture_pre_write_locked_with_settings,
    clear_journal_op_locked, close_active_entry_for_new_file_locked, commit_delete_locked,
    commit_rename_locked, current_unix_ms, history_index_exists, is_history_enabled,
    read_history_settings_for_write, try_fast_coalesced_hit_for_write,
    verify_captured_record_bytes, CaptureOutcome, HistoryRequirement, HistoryTrigger,
    PendingJournalOp, VaultWriteLock,
};
#[cfg(windows)]
use super::paths::win_handle;
use super::paths::{
    ensure_md_ext, is_markdown_file, normalize_rel_path, resolve_vault_path, strip_md_ext,
};
use super::tree::list_pages;
use super::types::{DeleteOutcome, RenameOutcome, RewrittenNote};
use crate::markdown;
use std::fs;
use std::io::Read;
use std::path::Path;
use std::time::UNIX_EPOCH;

pub fn read_note(root: &Path, rel_path: &str) -> crate::error::Result<String> {
    let canon_root = fs::canonicalize(root).map_err(crate::error::Error::from)?;
    let full =
        resolve_vault_path(&canon_root, rel_path).map_err(crate::error::Error::InvalidPath)?;
    if full.is_dir() {
        return Err(crate::error::Error::InvalidPath(format!(
            "Path is not a file: {rel_path}"
        )));
    }
    let mut file = match fs::File::open(&full) {
        Ok(f) => f,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Err(crate::error::Error::NotFound(format!(
                "Note does not exist: {rel_path}"
            )));
        }
        Err(err) => return Err(crate::error::Error::from(err)),
    };
    let meta = file.metadata().map_err(crate::error::Error::from)?;
    if !meta.is_file() {
        return Err(crate::error::Error::InvalidPath(format!(
            "Path is not a file: {rel_path}"
        )));
    }
    #[cfg(windows)]
    {
        let final_path =
            win_handle::final_path_of_file(&file).map_err(crate::error::Error::from)?;
        if !final_path.starts_with(&canon_root) {
            return Err(crate::error::Error::InvalidPath(
                "Access denied: file handle escapes vault root".to_string(),
            ));
        }
    }
    let mut out = String::new();
    file.read_to_string(&mut out)
        .map_err(crate::error::Error::from)?;
    Ok(out)
}

/// Computes a fast deterministic 64-bit FNV-1a hex hash of file contents.
pub fn content_hash(content: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in content.as_bytes() {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{hash:016x}")
}

fn hash_resolved_file(
    canon_root: &Path,
    full: &Path,
    rel_path: &str,
) -> crate::error::Result<String> {
    if full.is_dir() {
        return Err(crate::error::Error::InvalidPath(format!(
            "Path is not a file: {rel_path}"
        )));
    }
    let mut file = match fs::File::open(full) {
        Ok(f) => f,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Err(crate::error::Error::NotFound(format!(
                "Note does not exist: {rel_path}"
            )));
        }
        Err(err) => return Err(crate::error::Error::from(err)),
    };
    let meta = file.metadata().map_err(crate::error::Error::from)?;
    if !meta.is_file() {
        return Err(crate::error::Error::InvalidPath(format!(
            "Path is not a file: {rel_path}"
        )));
    }
    #[cfg(windows)]
    {
        let final_path =
            win_handle::final_path_of_file(&file).map_err(crate::error::Error::from)?;
        if !final_path.starts_with(canon_root) {
            return Err(crate::error::Error::InvalidPath(
                "Access denied: file handle escapes vault root".to_string(),
            ));
        }
    }
    #[cfg(not(windows))]
    let _ = canon_root;

    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    let mut buf = [0u8; 8192];
    loop {
        let n = file.read(&mut buf).map_err(crate::error::Error::from)?;
        if n == 0 {
            break;
        }
        for &b in &buf[..n] {
            hash ^= u64::from(b);
            hash = hash.wrapping_mul(0x0100_0000_01b3);
        }
    }
    Ok(format!("{hash:016x}"))
}

/// Streams note bytes through an 8 KiB stack buffer to compute the FNV-1a hash
/// without allocating the entire note contents on the heap.
pub fn hash_note_streaming(root: &Path, rel_path: &str) -> crate::error::Result<String> {
    let canon_root = fs::canonicalize(root).map_err(crate::error::Error::from)?;
    let full =
        resolve_vault_path(&canon_root, rel_path).map_err(crate::error::Error::InvalidPath)?;
    hash_resolved_file(&canon_root, &full, rel_path)
}

/// Returns the file modification timestamp in Unix epoch milliseconds, if available.
pub fn read_note_mtime_ms(root: &Path, rel_path: &str) -> Option<u64> {
    let full = resolve_vault_path(root, rel_path).ok()?;
    let meta = fs::metadata(&full).ok()?;
    let modified = meta.modified().ok()?;
    let millis = modified.duration_since(UNIX_EPOCH).ok()?.as_millis();
    u64::try_from(millis).ok()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WriteNoteOutcome {
    pub content_hash: String,
    pub mtime_ms: Option<u64>,
    pub sidecar_error: Option<String>,
    pub publish_warning: Option<String>,
}

pub fn write_note_detailed(
    root: &Path,
    rel_path: &str,
    content: &str,
) -> Result<WriteNoteOutcome, String> {
    let full = resolve_vault_path(root, rel_path)?;
    let publish_outcome = crate::fs_util::write_atomic_durable_detailed(&full, content.as_bytes())
        .map_err(|e| format!("Failed to save {rel_path}: {e}"))?;
    invalidate_vault_cache_entry(root, rel_path);
    let hash = content_hash(content);
    let mtime_ms = read_note_mtime_ms(root, rel_path);
    let sidecar_error =
        super::blocks::sync_note_block_sidecar_from_markdown(root, rel_path, content).err();
    Ok(WriteNoteOutcome {
        content_hash: hash,
        mtime_ms,
        sidecar_error,
        publish_warning: publish_outcome.combined_warning(),
    })
}

pub fn write_note(root: &Path, rel_path: &str, content: &str) -> Result<(), String> {
    let outcome = write_note_detailed(root, rel_path, content)?;
    if let Some(err) = outcome.sidecar_error {
        return Err(err);
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CheckedWriteOutcome {
    Saved {
        content_hash: String,
        mtime_ms: Option<u64>,
        sidecar_error: Option<String>,
        publish_warning: Option<String>,
        history_warning: Option<String>,
    },
    DeletedOnDisk,
    ModifiedOnDisk {
        disk_md: String,
        disk_hash: String,
        mtime_ms: Option<u64>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AppendNoteOutcome {
    Appended {
        rel_path: String,
        bytes: usize,
        content_hash: String,
        sidecar_error: Option<String>,
        publish_warning: Option<String>,
        history_warning: Option<String>,
    },
    Conflict,
}

fn verify_expected_destination_for_publish(
    canon_root: &Path,
    full: &Path,
    norm_rel: &str,
    expected: &str,
) -> crate::fs_util::PreAttemptCheck<Result<CheckedWriteOutcome, String>> {
    use crate::fs_util::PreAttemptCheck;

    match hash_resolved_file(canon_root, full, norm_rel) {
        Ok(stream_hash) => {
            if stream_hash == expected {
                PreAttemptCheck::Ok
            } else {
                let disk_md = match read_note(canon_root, norm_rel) {
                    Ok(txt) => txt,
                    Err(err) if err.is_not_found() => {
                        return PreAttemptCheck::Abort(Ok(CheckedWriteOutcome::DeletedOnDisk));
                    }
                    Err(crate::error::Error::Io(io_err))
                        if crate::fs_util::is_transient_fs_error(&io_err) =>
                    {
                        return PreAttemptCheck::RetryTransient(io_err);
                    }
                    Err(err) => return PreAttemptCheck::Abort(Err(err.to_string())),
                };
                let disk_hash = content_hash(&disk_md);
                if disk_hash == expected {
                    PreAttemptCheck::Ok
                } else {
                    let mtime_ms = read_note_mtime_ms(canon_root, norm_rel);
                    PreAttemptCheck::Abort(Ok(CheckedWriteOutcome::ModifiedOnDisk {
                        disk_md,
                        disk_hash,
                        mtime_ms,
                    }))
                }
            }
        }
        Err(err) if err.is_not_found() => {
            PreAttemptCheck::Abort(Ok(CheckedWriteOutcome::DeletedOnDisk))
        }
        Err(crate::error::Error::Io(io_err)) if crate::fs_util::is_transient_fs_error(&io_err) => {
            PreAttemptCheck::RetryTransient(io_err)
        }
        Err(err) => PreAttemptCheck::Abort(Err(err.to_string())),
    }
}

struct WriteWithHistoryOpts<'a> {
    expected_hash: Option<&'a str>,
    expect_absent: bool,
    force: bool,
    trigger: HistoryTrigger,
    requirement: HistoryRequirement,
}

fn write_note_with_history_locked(
    canon_root: &Path,
    lock: &VaultWriteLock,
    norm_rel: &str,
    content: &str,
    opts: WriteWithHistoryOpts<'_>,
) -> Result<CheckedWriteOutcome, String> {
    write_note_with_history_locked_hooked(canon_root, lock, norm_rel, content, opts, None)
}

fn write_note_with_history_locked_hooked(
    canon_root: &Path,
    lock: &VaultWriteLock,
    norm_rel: &str,
    content: &str,
    opts: WriteWithHistoryOpts<'_>,
    on_transient_retry: Option<&mut dyn FnMut(usize)>,
) -> Result<CheckedWriteOutcome, String> {
    let WriteWithHistoryOpts {
        expected_hash,
        expect_absent,
        force,
        trigger,
        requirement,
    } = opts;
    let full = resolve_vault_path(canon_root, norm_rel)?;
    let new_hash = content_hash(content);

    if expect_absent {
        if let Some(parent) = full.parent().filter(|p| !p.as_os_str().is_empty()) {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create parent folder for {norm_rel}: {e}"))?;
        }
        let publish_outcome = match crate::fs_util::create_file_atomic_durable(
            &full,
            content.as_bytes(),
        ) {
            Ok(outcome) => outcome,
            Err(crate::fs_util::ExclusiveCreateError::AlreadyExists) => {
                return match read_note(canon_root, norm_rel) {
                    Ok(disk_md) => {
                        let disk_hash = content_hash(&disk_md);
                        let mtime_ms = read_note_mtime_ms(canon_root, norm_rel);
                        Ok(CheckedWriteOutcome::ModifiedOnDisk {
                            disk_md,
                            disk_hash,
                            mtime_ms,
                        })
                    }
                    Err(err) if err.is_not_found() => Ok(CheckedWriteOutcome::DeletedOnDisk),
                    Err(err) => Err(format!(
                        "File reappeared at {norm_rel} and could not be read: {err}"
                    )),
                };
            }
            Err(crate::fs_util::ExclusiveCreateError::UnsupportedPublication(io_err)) => {
                return Err(format!(
                        "Safe atomic note recreation is not supported on this filesystem for {norm_rel}: {io_err}"
                    ));
            }
            Err(crate::fs_util::ExclusiveCreateError::Io(io_err)) => {
                return Err(format!("Failed to recreate {norm_rel}: {io_err}"));
            }
        };
        invalidate_vault_structure_and_entry(canon_root, norm_rel);
        let mtime_ms = read_note_mtime_ms(canon_root, norm_rel);
        let sidecar_error =
            super::blocks::sync_note_block_sidecar_from_markdown(canon_root, norm_rel, content)
                .err();
        return Ok(CheckedWriteOutcome::Saved {
            content_hash: new_hash,
            mtime_ms,
            sidecar_error,
            publish_warning: publish_outcome.combined_warning(),
            history_warning: None,
        });
    }

    let mut verified_disk_hash: Option<String> = None;

    if !force {
        if let Some(expected) = expected_hash {
            match hash_resolved_file(canon_root, &full, norm_rel) {
                Ok(stream_hash) => {
                    if stream_hash == expected {
                        verified_disk_hash = Some(stream_hash);
                    } else {
                        let disk_md = match read_note(canon_root, norm_rel) {
                            Ok(txt) => txt,
                            Err(err) if err.is_not_found() => {
                                return Ok(CheckedWriteOutcome::DeletedOnDisk);
                            }
                            Err(err) => return Err(err.to_string()),
                        };
                        let disk_hash = content_hash(&disk_md);
                        if disk_hash != expected {
                            let mtime_ms = read_note_mtime_ms(canon_root, norm_rel);
                            return Ok(CheckedWriteOutcome::ModifiedOnDisk {
                                disk_md,
                                disk_hash,
                                mtime_ms,
                            });
                        }
                        verified_disk_hash = Some(disk_hash);
                    }
                }
                Err(err) if err.is_not_found() => return Ok(CheckedWriteOutcome::DeletedOnDisk),
                Err(err) => return Err(err.to_string()),
            }
        }
    }

    let mut history_warning: Option<String> = None;
    let mut fast_coalesced_pending_update = false;

    if full.is_file() {
        let fast_hit = verified_disk_hash
            .as_deref()
            .and_then(|h| try_fast_coalesced_hit_for_write(canon_root, norm_rel, h, trigger));

        match fast_hit {
            Some(CaptureOutcome::Coalesced) => {
                if requirement == HistoryRequirement::RequiredRollback {
                    return Err(
                        "Write aborted: mandatory rollback checkpoint cannot reuse an automatic coalescing window."
                            .to_string(),
                    );
                }
                fast_coalesced_pending_update = true;
            }
            Some(CaptureOutcome::Disabled) => {
                if requirement == HistoryRequirement::RequiredRollback {
                    return Err(
                        "Write aborted: version history capture is disabled so a required rollback checkpoint could not be recorded."
                            .to_string(),
                    );
                }
            }
            _ => {
                let ws = read_history_settings_for_write(canon_root);
                let cfg = &ws.cfg;
                let history_needed =
                    requirement == HistoryRequirement::RequiredRollback || cfg.enabled;
                if cfg.config_error {
                    let cfg_warn = cfg.warning.clone().unwrap_or_else(|| {
                        "Version history is off, because its settings could not be read. Turn it on again in Settings, History & Storage."
                            .to_string()
                    });
                    if requirement == HistoryRequirement::RequiredRollback {
                        return Err(format!(
                            "Write aborted: required rollback checkpoint failed ({cfg_warn})"
                        ));
                    }
                    history_warning = Some(cfg_warn);
                } else if history_needed {
                    let ret_limits = ws.limits;
                    match read_note(canon_root, norm_rel) {
                        Ok(prev_md) => {
                            if prev_md != content {
                                match capture_pre_write_locked_with_settings(
                                    canon_root,
                                    lock,
                                    norm_rel,
                                    &prev_md,
                                    &new_hash,
                                    trigger,
                                    ret_limits,
                                    current_unix_ms(),
                                    Some(&ws),
                                ) {
                                    Ok(CaptureOutcome::Captured {
                                        note_id,
                                        record_id,
                                        warning,
                                        ..
                                    }) => {
                                        if requirement == HistoryRequirement::RequiredRollback {
                                            if let Err(err) = verify_captured_record_bytes(
                                                canon_root, &note_id, record_id, &prev_md,
                                            ) {
                                                return Err(format!("Write aborted: {err}"));
                                            }
                                        }
                                        if warning.is_some() {
                                            history_warning = warning;
                                        }
                                    }
                                    Ok(CaptureOutcome::Coalesced) => {
                                        if requirement == HistoryRequirement::RequiredRollback {
                                            return Err(
                                                "Write aborted: mandatory rollback checkpoint was not recorded cleanly."
                                                    .to_string(),
                                            );
                                        }
                                    }
                                    Ok(CaptureOutcome::Disabled) => {
                                        if requirement == HistoryRequirement::RequiredRollback {
                                            return Err(
                                                "Write aborted: version history capture is disabled so a required rollback checkpoint could not be recorded."
                                                    .to_string(),
                                            );
                                        }
                                    }
                                    Ok(CaptureOutcome::SkippedOverCap(reason)) => {
                                        if requirement == HistoryRequirement::RequiredRollback {
                                            return Err(format!(
                                                "Write aborted: required rollback checkpoint failed ({reason})"
                                            ));
                                        }
                                        history_warning = Some(reason);
                                    }
                                    Err(err) => {
                                        if requirement == HistoryRequirement::RequiredRollback {
                                            return Err(format!(
                                                "Write aborted: required rollback checkpoint failed ({err})"
                                            ));
                                        }
                                        history_warning = Some(err);
                                    }
                                }
                            }
                        }
                        Err(err) => {
                            if requirement == HistoryRequirement::RequiredRollback {
                                return Err(format!(
                                    "Write aborted: required rollback checkpoint could not read existing bytes ({err})"
                                ));
                            }
                            history_warning = Some(format!(
                                "Version history skipped because previous bytes could not be read as UTF-8 ({err})"
                            ));
                        }
                    }
                }
            }
        }
    }

    let publish_outcome = if !force {
        if let Some(expected) = expected_hash {
            match crate::fs_util::write_atomic_durable_checked(
                &full,
                content.as_bytes(),
                || verify_expected_destination_for_publish(canon_root, &full, norm_rel, expected),
                on_transient_retry,
            ) {
                Ok(outcome) => outcome,
                Err(crate::fs_util::CheckedPublishError::Check(early_outcome)) => {
                    return early_outcome;
                }
                Err(crate::fs_util::CheckedPublishError::Io(e)) => {
                    return Err(format!("Failed to save {norm_rel}: {e}"));
                }
            }
        } else {
            crate::fs_util::write_atomic_durable_detailed(&full, content.as_bytes())
                .map_err(|e| format!("Failed to save {norm_rel}: {e}"))?
        }
    } else {
        crate::fs_util::write_atomic_durable_detailed(&full, content.as_bytes())
            .map_err(|e| format!("Failed to save {norm_rel}: {e}"))?
    };

    if fast_coalesced_pending_update {
        super::history::update_coalesce_post_write_hash(canon_root, norm_rel, &new_hash);
    }
    invalidate_vault_cache_entry(canon_root, norm_rel);
    let mtime_ms = read_note_mtime_ms(canon_root, norm_rel);
    let sidecar_error =
        super::blocks::sync_note_block_sidecar_from_markdown(canon_root, norm_rel, content).err();

    Ok(CheckedWriteOutcome::Saved {
        content_hash: new_hash,
        mtime_ms,
        sidecar_error,
        publish_warning: publish_outcome.combined_warning(),
        history_warning,
    })
}

/// Captures pre-overwrite version history and performs conflict-checked atomic durable save
/// under the cross-process vault write lock.
pub fn write_note_with_history(
    root: &Path,
    rel_path: &str,
    content: &str,
    expected_hash: Option<&str>,
    force: bool,
    trigger: HistoryTrigger,
    requirement: HistoryRequirement,
) -> Result<CheckedWriteOutcome, String> {
    write_note_with_history_checked(
        root,
        rel_path,
        content,
        expected_hash,
        false,
        force,
        trigger,
        requirement,
    )
}

/// Variant of `write_note_with_history` supporting atomic create-only recreation (`expect_absent`).
#[allow(clippy::too_many_arguments)]
pub fn write_note_with_history_checked(
    root: &Path,
    rel_path: &str,
    content: &str,
    expected_hash: Option<&str>,
    expect_absent: bool,
    force: bool,
    trigger: HistoryTrigger,
    requirement: HistoryRequirement,
) -> Result<CheckedWriteOutcome, String> {
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let norm_rel = normalize_rel_path(rel_path)?;
    let lock = acquire_vault_write_lock(&canon_root)?;
    write_note_with_history_locked(
        &canon_root,
        &lock,
        &norm_rel,
        content,
        WriteWithHistoryOpts {
            expected_hash,
            expect_absent,
            force,
            trigger,
            requirement,
        },
    )
}

/// Deterministic retry-hook variant of `write_note_with_history` for integration testing.
#[doc(hidden)]
#[allow(clippy::too_many_arguments)]
pub fn write_note_with_history_with_retry_hook<F>(
    root: &Path,
    rel_path: &str,
    content: &str,
    expected_hash: Option<&str>,
    force: bool,
    trigger: HistoryTrigger,
    requirement: HistoryRequirement,
    mut on_transient_retry: F,
) -> Result<CheckedWriteOutcome, String>
where
    F: FnMut(usize),
{
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let norm_rel = normalize_rel_path(rel_path)?;
    let lock = acquire_vault_write_lock(&canon_root)?;
    write_note_with_history_locked_hooked(
        &canon_root,
        &lock,
        &norm_rel,
        content,
        WriteWithHistoryOpts {
            expected_hash,
            expect_absent: false,
            force,
            trigger,
            requirement,
        },
        Some(&mut on_transient_retry),
    )
}

/// Atomically reads, checks `expected_hash`, captures `McpWrite` history, and appends to a note
/// under the cross-process vault lock.
pub fn append_to_note_with_history(
    root: &Path,
    rel_path: &str,
    addition: &str,
    expected_hash: Option<&str>,
) -> Result<AppendNoteOutcome, String> {
    append_to_note_with_history_impl(root, rel_path, addition, expected_hash, None)
}

/// Deterministic retry-hook variant of `append_to_note_with_history` for integration testing.
#[doc(hidden)]
pub fn append_to_note_with_history_with_retry_hook<F>(
    root: &Path,
    rel_path: &str,
    addition: &str,
    expected_hash: Option<&str>,
    mut on_transient_retry: F,
) -> Result<AppendNoteOutcome, String>
where
    F: FnMut(usize),
{
    append_to_note_with_history_impl(
        root,
        rel_path,
        addition,
        expected_hash,
        Some(&mut on_transient_retry),
    )
}

fn append_to_note_with_history_impl(
    root: &Path,
    rel_path: &str,
    addition: &str,
    expected_hash: Option<&str>,
    on_transient_retry: Option<&mut dyn FnMut(usize)>,
) -> Result<AppendNoteOutcome, String> {
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let norm = normalize_rel_path(rel_path)?;
    let lock = acquire_vault_write_lock(&canon_root)?;
    let existing = read_note(&canon_root, &norm).map_err(|e| e.to_string())?;
    let actual_hash = content_hash(&existing);
    if let Some(expected) = expected_hash {
        if actual_hash != expected {
            return Ok(AppendNoteOutcome::Conflict);
        }
    }

    let trimmed_addition = addition.trim_start_matches(['\r', '\n']);
    let next_content = if existing.trim().is_empty() {
        trimmed_addition.to_string()
    } else {
        format!(
            "{}\n\n{}",
            existing.trim_end_matches(['\r', '\n']),
            trimmed_addition
        )
    };
    let byte_len = next_content.len();

    match write_note_with_history_locked_hooked(
        &canon_root,
        &lock,
        &norm,
        &next_content,
        WriteWithHistoryOpts {
            expected_hash: Some(&actual_hash),
            expect_absent: false,
            force: false,
            trigger: HistoryTrigger::McpWrite,
            requirement: HistoryRequirement::BestEffort,
        },
        on_transient_retry,
    )? {
        CheckedWriteOutcome::Saved {
            content_hash,
            sidecar_error,
            publish_warning,
            history_warning,
            ..
        } => Ok(AppendNoteOutcome::Appended {
            rel_path: norm,
            bytes: byte_len,
            content_hash,
            sidecar_error,
            publish_warning,
            history_warning,
        }),
        CheckedWriteOutcome::DeletedOnDisk | CheckedWriteOutcome::ModifiedOnDisk { .. } => {
            Ok(AppendNoteOutcome::Conflict)
        }
    }
}

pub struct CreatedNoteOutcome {
    pub rel_path: String,
    pub content_hash: String,
    pub sidecar_error: Option<String>,
    pub publish_warning: Option<String>,
}

pub fn create_note_with_content_locked(
    canon_root: &Path,
    lock: &VaultWriteLock,
    rel_path: &str,
    content: &str,
) -> Result<CreatedNoteOutcome, String> {
    let normalized = ensure_md_ext(&normalize_rel_path(rel_path)?);
    let full = resolve_vault_path(canon_root, &normalized)?;
    if full.symlink_metadata().is_ok() {
        return Err(format!("Note already exists: {normalized}"));
    }
    close_active_entry_for_new_file_locked(canon_root, lock, &normalized)?;
    if let Some(parent) = full.parent().filter(|p| !p.as_os_str().is_empty()) {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create parent folder for {normalized}: {e}"))?;
    }
    let rechecked = resolve_vault_path(canon_root, &normalized)?;
    let publish_outcome =
        crate::fs_util::create_file_atomic_durable(&rechecked, content.as_bytes()).map_err(
            |err| match err {
                crate::fs_util::ExclusiveCreateError::AlreadyExists => {
                    format!("Note already exists: {normalized}")
                }
                crate::fs_util::ExclusiveCreateError::UnsupportedPublication(io_err) => format!(
                    "Safe atomic note creation is not supported on this filesystem for {normalized}: {io_err}"
                ),
                crate::fs_util::ExclusiveCreateError::Io(io_err) => {
                    format!("Failed to create {normalized}: {io_err}")
                }
            },
        )?;
    invalidate_vault_structure_and_entry(canon_root, &normalized);
    let hash = content_hash(content);
    let sidecar_error = if content.is_empty() {
        None
    } else {
        super::blocks::sync_note_block_sidecar_from_markdown(canon_root, &normalized, content).err()
    };
    Ok(CreatedNoteOutcome {
        rel_path: normalized,
        content_hash: hash,
        sidecar_error,
        publish_warning: publish_outcome.combined_warning(),
    })
}

pub fn create_note_with_content(
    root: &Path,
    rel_path: &str,
    content: &str,
) -> Result<CreatedNoteOutcome, String> {
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let lock = acquire_vault_write_lock(&canon_root)?;
    create_note_with_content_locked(&canon_root, &lock, rel_path, content)
}

pub fn create_note(root: &Path, rel_path: &str) -> Result<String, String> {
    create_note_with_content(root, rel_path, "").map(|outcome| outcome.rel_path)
}

/// Creates a new note using a non-overwriting suffix (for example `(Conflict Copy)`).
/// Falls back to the vault root when `desired_parent_rel` no longer exists.
pub fn create_unique_note_with_content(
    root: &Path,
    desired_parent_rel: &str,
    stem: &str,
    suffix_label: &str,
    content: &str,
) -> Result<CreatedNoteOutcome, String> {
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let lock = acquire_vault_write_lock(&canon_root)?;

    let safe_parent = if !desired_parent_rel.trim().is_empty() {
        normalize_rel_path(desired_parent_rel)
            .ok()
            .filter(|norm_parent| {
                resolve_vault_path(&canon_root, norm_parent)
                    .map(|p| p.is_dir())
                    .unwrap_or(false)
            })
            .unwrap_or_default()
    } else {
        String::new()
    };

    let clean_stem: String = stem
        .trim()
        .chars()
        .filter(|c| {
            !matches!(
                c,
                '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\0'
            )
        })
        .collect();
    let final_stem = clean_stem.trim().trim_end_matches('.');
    let final_stem = if final_stem.is_empty() {
        "Recovered Note"
    } else {
        final_stem
    };

    for n in 1..=10_000u32 {
        let name = if n == 1 {
            format!("{final_stem} ({suffix_label}).md")
        } else {
            format!("{final_stem} ({suffix_label} {n}).md")
        };
        let candidate_rel = if safe_parent.is_empty() {
            name
        } else {
            format!("{safe_parent}/{name}")
        };
        match create_note_with_content_locked(&canon_root, &lock, &candidate_rel, content) {
            Ok(outcome) => return Ok(outcome),
            Err(err) if err.starts_with("Note already exists:") => continue,
            Err(err) => return Err(err),
        }
    }

    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let fallback_name = format!("{final_stem} ({suffix_label} {ts}).md");
    let candidate_rel = if safe_parent.is_empty() {
        fallback_name
    } else {
        format!("{safe_parent}/{fallback_name}")
    };
    create_note_with_content_locked(&canon_root, &lock, &candidate_rel, content)
}

pub fn create_folder(root: &Path, rel_path: &str) -> Result<String, String> {
    let normalized = normalize_rel_path(rel_path)?;
    let full = resolve_vault_path(root, &normalized)?;
    if full.exists() {
        return Err(format!("Folder already exists: {normalized}"));
    }
    fs::create_dir_all(&full).map_err(|e| format!("Failed to create folder {normalized}: {e}"))?;
    Ok(normalized)
}

struct LinkRewriteSpec {
    old_target: String,
    old_basename: String,
    new_target: String,
    basename_match: markdown::BasenameMatch,
}

fn rewrite_links_across_vault_batch_locked(
    canon_root: &Path,
    lock: &VaultWriteLock,
    specs: &[LinkRewriteSpec],
) -> Result<(Vec<RewrittenNote>, Vec<String>), String> {
    if specs.is_empty() {
        return Ok((Vec::new(), Vec::new()));
    }
    let pages = list_pages(canon_root)?;
    let mut rewritten = Vec::new();
    let mut warnings = Vec::new();
    for page in pages {
        let Ok(original) = read_note(canon_root, &page.rel_path) else {
            continue;
        };
        let mut current = original;
        let mut any_changed = false;
        for spec in specs {
            let res = markdown::rewrite_wikilinks(
                &current,
                &spec.old_target,
                &spec.old_basename,
                &spec.new_target,
                spec.basename_match,
            );
            if res.changed {
                current = res.markdown;
                any_changed = true;
            }
        }
        if any_changed {
            match write_note_with_history_locked(
                canon_root,
                lock,
                &page.rel_path,
                &current,
                WriteWithHistoryOpts {
                    expected_hash: None,
                    expect_absent: false,
                    force: true,
                    trigger: HistoryTrigger::WikilinkRewrite,
                    requirement: HistoryRequirement::BestEffort,
                },
            )? {
                CheckedWriteOutcome::Saved {
                    content_hash,
                    sidecar_error,
                    publish_warning,
                    history_warning,
                    ..
                } => {
                    if let Some(err) = sidecar_error {
                        warnings.push(format!("{}: {err}", page.rel_path));
                    }
                    if let Some(w) = publish_warning {
                        warnings.push(format!("{}: {w}", page.rel_path));
                    }
                    if let Some(w) = history_warning {
                        warnings.push(format!("{}: {w}", page.rel_path));
                    }
                    rewritten.push(RewrittenNote {
                        rel_path: page.rel_path,
                        content_hash,
                    });
                }
                CheckedWriteOutcome::DeletedOnDisk | CheckedWriteOutcome::ModifiedOnDisk { .. } => {
                }
            }
        }
    }
    Ok((rewritten, warnings))
}

/// Renames a `.md` file or folder inside the vault, updating incoming `[[wikilinks]]`
/// under the cross-process vault write lock with non-overwriting publication.
pub fn rename_entry_tracked(
    root: &Path,
    old_rel: &str,
    new_rel: &str,
) -> Result<RenameOutcome, String> {
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let old_norm = normalize_rel_path(old_rel)?;
    let lock = acquire_vault_write_lock(&canon_root)?;

    let old_full = resolve_vault_path(&canon_root, &old_norm)?;
    if old_full.symlink_metadata().is_err() {
        return Err(format!("Path does not exist: {old_norm}"));
    }

    let is_dir = old_full.is_dir();
    let is_md = !is_dir && is_markdown_file(&old_full);
    let new_norm = if is_dir || !is_md {
        normalize_rel_path(new_rel)?
    } else {
        ensure_md_ext(&normalize_rel_path(new_rel)?)
    };

    if old_norm == new_norm {
        return Ok(RenameOutcome {
            new_rel_path: new_norm,
            rewritten_notes: Vec::new(),
            warnings: Vec::new(),
        });
    }

    let new_full = resolve_vault_path(&canon_root, &new_norm)?;
    let dest_exists = new_full.symlink_metadata().is_ok();
    let mut same_file_case_rename = false;
    if dest_exists {
        let old_parent_rel = old_norm.rsplit_once('/').map(|(p, _)| p).unwrap_or("");
        let new_parent_rel = new_norm.rsplit_once('/').map(|(p, _)| p).unwrap_or("");
        let old_name = old_norm
            .rsplit_once('/')
            .map(|(_, n)| n)
            .unwrap_or(&old_norm);
        let new_name = new_norm
            .rsplit_once('/')
            .map(|(_, n)| n)
            .unwrap_or(&new_norm);
        let case_only_path_match = old_parent_rel == new_parent_rel
            && old_name != new_name
            && old_name.to_lowercase() == new_name.to_lowercase();
        same_file_case_rename = case_only_path_match
            && crate::fs_util::is_same_file(&old_full, &new_full).unwrap_or(false);
        if !same_file_case_rename {
            return Err(format!("Destination already exists: {new_norm}"));
        }
    }

    let rename_target = if same_file_case_rename {
        let new_name = new_norm
            .rsplit_once('/')
            .map(|(_, n)| n)
            .unwrap_or(&new_norm);
        let parent = old_full
            .parent()
            .ok_or_else(|| format!("Invalid parent directory for {old_norm}"))?;
        let target = parent.join(new_name);
        if !target.starts_with(&canon_root) {
            return Err("Access denied: path escapes vault root".to_string());
        }
        target
    } else {
        new_full.clone()
    };

    if is_dir && !same_file_case_rename {
        let exact_prefix = new_norm.starts_with(&format!("{old_norm}/"));
        let fold_prefix = !exact_prefix
            && new_norm
                .to_lowercase()
                .starts_with(&format!("{}/", old_norm.to_lowercase()));
        let fold_same_parent = if fold_prefix {
            let depth = old_norm.split('/').count();
            let prefix_rel: String = new_norm
                .split('/')
                .take(depth)
                .collect::<Vec<_>>()
                .join("/");
            resolve_vault_path(&canon_root, &prefix_rel)
                .ok()
                .and_then(|cand| crate::fs_util::is_same_file(&old_full, &cand).ok())
                .unwrap_or(false)
        } else {
            false
        };
        if exact_prefix || fold_same_parent {
            return Err("Cannot move a folder into itself".to_string());
        }
    }

    if let Some(parent) = new_full.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create destination folder: {e}"))?;
    }

    let mut warnings = Vec::new();
    if !is_dir && !is_md {
        if same_file_case_rename {
            match crate::fs_util::rename_case_only_safe(&old_full, &rename_target) {
                Ok(out) => {
                    if let Some(w) = out.combined_warning() {
                        warnings.push(w);
                    }
                }
                Err(crate::fs_util::ExclusiveCreateError::AlreadyExists) => {
                    return Err(format!("Destination already exists: {new_norm}"));
                }
                Err(crate::fs_util::ExclusiveCreateError::UnsupportedPublication(io_err)) => {
                    return Err(format!(
                        "Safe atomic no-replace rename is not supported on this filesystem for {old_norm} to {new_norm}: {io_err}"
                    ));
                }
                Err(crate::fs_util::ExclusiveCreateError::Io(e)) => {
                    return Err(format!("Failed to rename {old_norm} to {new_norm}: {e}"));
                }
            }
        } else {
            match crate::fs_util::rename_no_replace(&old_full, &new_full) {
                Ok(out) => {
                    if let Some(w) = out.combined_warning() {
                        warnings.push(w);
                    }
                }
                Err(crate::fs_util::ExclusiveCreateError::AlreadyExists) => {
                    return Err(format!("Destination already exists: {new_norm}"));
                }
                Err(crate::fs_util::ExclusiveCreateError::UnsupportedPublication(io_err)) => {
                    return Err(format!(
                        "Safe atomic no-replace rename is not supported on this filesystem for {old_norm} to {new_norm}: {io_err}"
                    ));
                }
                Err(err) => {
                    return Err(format!("Failed to rename {old_norm} to {new_norm}: {err}"))
                }
            }
        }
        invalidate_asset_index(&canon_root);
        return Ok(RenameOutcome {
            new_rel_path: new_norm,
            rewritten_notes: Vec::new(),
            warnings,
        });
    }

    // Collect pre-rename page metadata so we can update wikilinks and history lookup accurately.
    let pages_before = list_pages(&canon_root)?;
    let mut history_pairs: Vec<(String, String)> = Vec::new();
    if !is_dir && is_md {
        history_pairs.push((old_norm.clone(), new_norm.clone()));
    } else if is_dir {
        let prefix = format!("{old_norm}/");
        for page in &pages_before {
            if let Some(rest) = page.rel_path.strip_prefix(&prefix) {
                history_pairs.push((page.rel_path.clone(), format!("{new_norm}/{rest}")));
            }
        }
    }

    let track_history = !history_pairs.is_empty()
        && (is_history_enabled(&canon_root) || history_index_exists(&canon_root));
    if track_history {
        begin_journal_op_locked(
            &canon_root,
            &PendingJournalOp::Rename {
                pairs: history_pairs.clone(),
                recorded_at_ms: current_unix_ms(),
            },
        )?;
    }

    let move_outcome: Result<Option<String>, (String, bool)> = if !same_file_case_rename {
        match crate::fs_util::rename_no_replace(&old_full, &new_full) {
            Ok(out) => Ok(out.combined_warning()),
            Err(crate::fs_util::ExclusiveCreateError::AlreadyExists) => {
                Err((format!("Destination already exists: {new_norm}"), true))
            }
            Err(crate::fs_util::ExclusiveCreateError::UnsupportedPublication(io_err)) => Err((
                format!(
                    "Safe atomic no-replace rename is not supported on this filesystem for {old_norm} to {new_norm}: {io_err}"
                ),
                true,
            )),
            Err(crate::fs_util::ExclusiveCreateError::Io(io_err)) => {
                let guaranteed_noop =
                    old_full.symlink_metadata().is_ok() && new_full.symlink_metadata().is_err();
                Err((
                    format!("Failed to rename {old_norm} to {new_norm}: {io_err}"),
                    guaranteed_noop,
                ))
            }
        }
    } else {
        match crate::fs_util::rename_case_only_safe(&old_full, &rename_target) {
            Ok(out) => Ok(out.combined_warning()),
            Err(crate::fs_util::ExclusiveCreateError::AlreadyExists) => {
                Err((format!("Destination already exists: {new_norm}"), true))
            }
            Err(crate::fs_util::ExclusiveCreateError::UnsupportedPublication(io_err)) => Err((
                format!(
                    "Safe atomic no-replace rename is not supported on this filesystem for {old_norm} to {new_norm}: {io_err}"
                ),
                true,
            )),
            Err(crate::fs_util::ExclusiveCreateError::Io(e)) => {
                let guaranteed_noop = old_full.symlink_metadata().is_ok();
                Err((
                    format!("Failed to rename {old_norm} to {new_norm}: {e}"),
                    guaranteed_noop,
                ))
            }
        }
    };

    match move_outcome {
        Ok(Some(w)) => warnings.push(w),
        Ok(None) => {}
        Err((err, guaranteed_noop)) => {
            if track_history && guaranteed_noop {
                clear_journal_op_locked(&canon_root);
            }
            if track_history && !guaranteed_noop {
                return Err(format!(
                    "{err} (retained version history journal entry for crash/conflict recovery)"
                ));
            }
            return Err(err);
        }
    }

    if track_history {
        if let Err(err) = commit_rename_locked(&canon_root, &history_pairs) {
            warnings.push(format!(
                "Note moved on disk, but version history metadata update deferred: {err}"
            ));
        }
    }

    let mut specs = Vec::new();
    if !is_dir && is_markdown_file(&rename_target) {
        super::blocks::migrate_sidecar_on_rename(&canon_root, &old_norm, &new_norm);
        let old_target = strip_md_ext(&old_norm);
        let new_target = strip_md_ext(&new_norm);
        let old_basename = old_target.rsplit('/').next().unwrap_or(&old_target);
        let basename_count = pages_before
            .iter()
            .filter(|p| p.title.eq_ignore_ascii_case(old_basename))
            .count();
        specs.push(LinkRewriteSpec {
            old_target: old_target.clone(),
            old_basename: old_basename.to_string(),
            new_target,
            basename_match: if basename_count <= 1 {
                markdown::BasenameMatch::UniqueOnly
            } else {
                markdown::BasenameMatch::IgnoreAmbiguous
            },
        });
    } else if is_dir {
        let prefix = format!("{old_norm}/");
        for page in &pages_before {
            if let Some(rest) = page.rel_path.strip_prefix(&prefix) {
                let old_target = strip_md_ext(&page.rel_path);
                let new_rel_child = format!("{new_norm}/{rest}");
                super::blocks::migrate_sidecar_on_rename(
                    &canon_root,
                    &page.rel_path,
                    &new_rel_child,
                );
                let new_target = strip_md_ext(&new_rel_child);
                let old_basename = old_target.rsplit('/').next().unwrap_or(&old_target);
                let basename_count = pages_before
                    .iter()
                    .filter(|p| p.title.eq_ignore_ascii_case(old_basename))
                    .count();
                specs.push(LinkRewriteSpec {
                    old_target: old_target.clone(),
                    old_basename: old_basename.to_string(),
                    new_target,
                    basename_match: if basename_count <= 1 {
                        markdown::BasenameMatch::UniqueOnly
                    } else {
                        markdown::BasenameMatch::IgnoreAmbiguous
                    },
                });
            }
        }
    }

    let (rewritten_notes, rewrite_warnings) =
        rewrite_links_across_vault_batch_locked(&canon_root, &lock, &specs)?;
    warnings.extend(rewrite_warnings);
    invalidate_vault_cache(&canon_root);
    Ok(RenameOutcome {
        new_rel_path: new_norm,
        rewritten_notes,
        warnings,
    })
}

/// Renames a `.md` file or folder inside the vault, automatically updating incoming `[[wikilinks]]`.
pub fn rename_entry(root: &Path, old_rel: &str, new_rel: &str) -> Result<String, String> {
    rename_entry_tracked(root, old_rel, new_rel).map(|outcome| outcome.new_rel_path)
}

pub fn delete_entry(root: &Path, rel_path: &str) -> Result<(), String> {
    delete_entry_with_options(root, rel_path, false).map(|_| ())
}

pub fn delete_entry_with_options(
    root: &Path,
    rel_path: &str,
    allow_missing_history: bool,
) -> Result<DeleteOutcome, String> {
    let norm = normalize_rel_path(rel_path)?;
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let lock = acquire_vault_write_lock(&canon_root)?;
    let full = resolve_vault_path(&canon_root, &norm)?;
    if full == canon_root {
        return Err("Cannot delete the vault root folder".to_string());
    }
    if !full.exists() {
        return Err(format!("Path does not exist: {norm}"));
    }

    let mut warnings = Vec::new();
    let ws = read_history_settings_for_write(&canon_root);
    let cfg = &ws.cfg;
    let has_idx = history_index_exists(&canon_root);

    if full.is_dir() {
        let prefix = format!("{norm}/");
        let pages = list_pages(&canon_root)?;
        let removed_md_rels: Vec<String> = pages
            .into_iter()
            .filter(|p| p.rel_path.starts_with(&prefix))
            .map(|p| p.rel_path)
            .collect();

        if !removed_md_rels.is_empty() {
            if cfg.config_error && !allow_missing_history {
                let cfg_warn = cfg.warning.clone().unwrap_or_else(|| {
                    "Version history is off, because its settings could not be read. Turn it on again in Settings, History & Storage."
                        .to_string()
                });
                return Err(format!(
                    "DELETE_MISSING_HISTORY: Version history settings error prevents pre-delete backup of {}: {cfg_warn}",
                    removed_md_rels.join(", ")
                ));
            }
            if cfg.enabled {
                let ret_limits = ws.limits;
                let mut missing = Vec::new();
                for child_rel in &removed_md_rels {
                    match read_note(&canon_root, child_rel) {
                        Ok(prev_md) => {
                            match capture_pre_write_locked_with_settings(
                                &canon_root,
                                &lock,
                                child_rel,
                                &prev_md,
                                "",
                                HistoryTrigger::PreDelete,
                                ret_limits,
                                current_unix_ms(),
                                Some(&ws),
                            ) {
                                Ok(CaptureOutcome::Captured { warning, .. }) => {
                                    if let Some(w) = warning {
                                        warnings.push(w);
                                    }
                                }
                                Ok(CaptureOutcome::Disabled) => {
                                    missing.push(format!("{child_rel} (history disabled)"));
                                }
                                Ok(CaptureOutcome::Coalesced) => {
                                    missing
                                        .push(format!("{child_rel} (coalesced without baseline)"));
                                }
                                Ok(CaptureOutcome::SkippedOverCap(reason)) => {
                                    missing.push(format!("{child_rel} ({reason})"));
                                }
                                Err(err) => missing.push(format!("{child_rel} ({err})")),
                            }
                        }
                        Err(err) => missing.push(format!("{child_rel} ({err})")),
                    }
                }
                if !missing.is_empty() {
                    let msg = format!(
                        "Version history could not back up {} before permanent deletion: {}",
                        removed_md_rels.join(", "),
                        missing.join("; ")
                    );
                    if !allow_missing_history {
                        return Err(format!("DELETE_MISSING_HISTORY: {msg}"));
                    }
                    warnings.push(msg);
                }
            }
        }

        let track_history = !removed_md_rels.is_empty() && (cfg.enabled || has_idx);
        let mut journal_armed = false;
        if track_history {
            match begin_journal_op_locked(
                &canon_root,
                &PendingJournalOp::Delete {
                    rel_paths: removed_md_rels.clone(),
                    recorded_at_ms: current_unix_ms(),
                },
            ) {
                Ok(()) => journal_armed = true,
                Err(err) if !allow_missing_history => return Err(err),
                Err(err) => warnings.push(format!(
                    "Version history delete journal unavailable ({err}); folder was still deleted."
                )),
            }
        }

        let trashed_meta = match super::trash::move_to_trash_locked(&canon_root, &norm, &full) {
            Ok(meta) => meta,
            Err(err) => {
                if journal_armed {
                    clear_journal_op_locked(&canon_root);
                }
                return Err(format!("Failed to delete folder {norm}: {err}"));
            }
        };
        let trash_id = Some(trashed_meta.id);

        if journal_armed {
            if let Err(err) = commit_delete_locked(&canon_root, &removed_md_rels) {
                warnings.push(format!(
                    "Deleted folder on disk, but version history tombstone update deferred: {err}"
                ));
            }
        }

        super::blocks::delete_sidecars_for_folder(&canon_root, &removed_md_rels);
        invalidate_vault_cache(&canon_root);
        Ok(DeleteOutcome { warnings, trash_id })
    } else {
        let was_md = is_markdown_file(&full);
        if was_md {
            if cfg.config_error && !allow_missing_history {
                return Err(format!(
                    "DELETE_MISSING_HISTORY: Version history settings error prevents pre-delete backup of {norm}: {}",
                    cfg.warning.clone().unwrap_or_default()
                ));
            }
            if cfg.enabled {
                let ret_limits = ws.limits;
                let backup_issue = match read_note(&canon_root, &norm) {
                    Ok(prev_md) => {
                        match capture_pre_write_locked_with_settings(
                            &canon_root,
                            &lock,
                            &norm,
                            &prev_md,
                            "",
                            HistoryTrigger::PreDelete,
                            ret_limits,
                            current_unix_ms(),
                            Some(&ws),
                        ) {
                            Ok(CaptureOutcome::Captured { warning, .. }) => {
                                if let Some(w) = warning {
                                    warnings.push(w);
                                }
                                None
                            }
                            Ok(CaptureOutcome::Disabled) => {
                                Some("version history capture is disabled".to_string())
                            }
                            Ok(CaptureOutcome::Coalesced) => {
                                Some("pre-delete baseline was not stored cleanly".to_string())
                            }
                            Ok(CaptureOutcome::SkippedOverCap(reason)) => Some(reason),
                            Err(err) => Some(err),
                        }
                    }
                    Err(err) => Some(err.to_string()),
                };
                if let Some(reason) = backup_issue {
                    let msg = format!(
                        "Version history cannot back up {norm} before permanent deletion ({reason})."
                    );
                    if !allow_missing_history {
                        return Err(format!("DELETE_MISSING_HISTORY: {msg}"));
                    }
                    warnings.push(msg);
                }
            }
            let rels = vec![norm.clone()];
            let track_history = cfg.enabled || has_idx;
            let mut journal_armed = false;
            if track_history {
                match begin_journal_op_locked(
                    &canon_root,
                    &PendingJournalOp::Delete {
                        rel_paths: rels.clone(),
                        recorded_at_ms: current_unix_ms(),
                    },
                ) {
                    Ok(()) => journal_armed = true,
                    Err(err) if !allow_missing_history => return Err(err),
                    Err(err) => warnings.push(format!(
                        "Version history delete journal unavailable ({err}); file was still deleted."
                    )),
                }
            }

            let trashed_meta = match super::trash::move_to_trash_locked(&canon_root, &norm, &full) {
                Ok(meta) => meta,
                Err(err) => {
                    if journal_armed {
                        clear_journal_op_locked(&canon_root);
                    }
                    return Err(format!("Failed to delete file {norm}: {err}"));
                }
            };
            if journal_armed {
                if let Err(err) = commit_delete_locked(&canon_root, &rels) {
                    warnings.push(format!(
                        "Deleted {norm} on disk, but version history tombstone update deferred: {err}"
                    ));
                }
            }
            super::blocks::delete_sidecar_for_note(&canon_root, &norm);
            invalidate_vault_structure_and_entry(&canon_root, &norm);
            Ok(DeleteOutcome {
                warnings,
                trash_id: Some(trashed_meta.id),
            })
        } else {
            let trashed_meta = super::trash::move_to_trash_locked(&canon_root, &norm, &full)
                .map_err(|e| format!("Failed to delete file {norm}: {e}"))?;
            invalidate_asset_index(&canon_root);
            Ok(DeleteOutcome {
                warnings,
                trash_id: Some(trashed_meta.id),
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn rename_entry_tracked_refuses_unsupported_no_replace_without_overwrite_fallback() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "skillweaver_notes_unsup_{}_{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        let root = fs::canonicalize(&dir).unwrap();
        super::super::history::update_history_settings(&root, true, false).unwrap();
        create_note_with_content(&root, "src.md", "original src\n").unwrap();

        let err = crate::fs_util::with_injected_unsupported_hardlink(|| {
            rename_entry_tracked(&root, "src.md", "dst.md").unwrap_err()
        });
        assert!(err.contains("Safe atomic no-replace rename is not supported"));
        assert_eq!(read_note(&root, "src.md").unwrap(), "original src\n");
        assert!(!root.join("dst.md").exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rename_entry_tracked_refuses_unsupported_asset_rename_without_overwrite_fallback() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "skillweaver_asset_unsup_{}_{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(dir.join("assets")).unwrap();
        let root = fs::canonicalize(&dir).unwrap();
        fs::write(root.join("assets/pic.png"), b"png-bytes").unwrap();

        let err = crate::fs_util::with_injected_unsupported_hardlink(|| {
            rename_entry_tracked(&root, "assets/pic.png", "assets/pic2.png").unwrap_err()
        });
        assert!(err.contains("Safe atomic no-replace rename is not supported"));
        assert_eq!(fs::read(root.join("assets/pic.png")).unwrap(), b"png-bytes");
        assert!(!root.join("assets/pic2.png").exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn post_publication_flush_warning_reconciles_hash_without_blind_retry() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "skillweaver_notes_flush_warn_{}_{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        let root = fs::canonicalize(&dir).unwrap();
        create_note_with_content(&root, "n.md", "v0").unwrap();
        let h0 = content_hash("v0");

        let out = crate::fs_util::with_injected_post_publish_flush_error(|| {
            write_note_with_history(
                &root,
                "n.md",
                "v1",
                Some(&h0),
                false,
                HistoryTrigger::ManualSave,
                HistoryRequirement::BestEffort,
            )
            .unwrap()
        });

        let h1 = match out {
            CheckedWriteOutcome::Saved {
                content_hash: ch,
                publish_warning,
                ..
            } => {
                assert!(publish_warning.is_some());
                assert_eq!(ch, content_hash("v1"));
                ch
            }
            other => panic!("expected Saved with warning, got {other:?}"),
        };
        assert_eq!(read_note(&root, "n.md").unwrap(), "v1");

        // Blind retry using stale pre-save hash h0 must detect ModifiedOnDisk instead of overwriting.
        let blind_retry = write_note_with_history(
            &root,
            "n.md",
            "v1-stale",
            Some(&h0),
            false,
            HistoryTrigger::ManualSave,
            HistoryRequirement::BestEffort,
        )
        .unwrap();
        assert!(matches!(
            blind_retry,
            CheckedWriteOutcome::ModifiedOnDisk { .. }
        ));

        // Reconciled retry with returned h1 succeeds cleanly.
        let reconciled = write_note_with_history(
            &root,
            "n.md",
            "v2",
            Some(&h1),
            false,
            HistoryTrigger::ManualSave,
            HistoryRequirement::BestEffort,
        )
        .unwrap();
        assert!(matches!(
            reconciled,
            CheckedWriteOutcome::Saved {
                publish_warning: None,
                ..
            }
        ));
        assert_eq!(read_note(&root, "n.md").unwrap(), "v2");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn p0_recreate_expect_absent_creates_when_missing_and_blocks_if_file_reappears() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "skillweaver_notes_expect_absent_{}_{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        let root = fs::canonicalize(&dir).unwrap();

        // Missing file succeeds and writes exact bytes.
        let created = write_note_with_history_checked(
            &root,
            "recreate.md",
            "MY_UNSAVED_TEXT",
            None,
            true,
            false,
            HistoryTrigger::ManualSave,
            HistoryRequirement::BestEffort,
        )
        .unwrap();
        assert!(matches!(created, CheckedWriteOutcome::Saved { .. }));
        assert_eq!(read_note(&root, "recreate.md").unwrap(), "MY_UNSAVED_TEXT");

        // Delete and simulate another program recreating the file with newer text.
        fs::remove_file(root.join("recreate.md")).unwrap();
        fs::write(root.join("recreate.md"), "NEWER_EXTERNAL").unwrap();

        // expect_absent must refuse to overwrite and return ModifiedOnDisk with NEWER_EXTERNAL.
        let blocked = write_note_with_history_checked(
            &root,
            "recreate.md",
            "STALE_RECREATE",
            None,
            true,
            false,
            HistoryTrigger::ManualSave,
            HistoryRequirement::BestEffort,
        )
        .unwrap();
        match blocked {
            CheckedWriteOutcome::ModifiedOnDisk {
                disk_md, disk_hash, ..
            } => {
                assert_eq!(disk_md, "NEWER_EXTERNAL");
                assert_eq!(disk_hash, content_hash("NEWER_EXTERNAL"));
            }
            other => panic!("expected ModifiedOnDisk, got {other:?}"),
        }
        assert_eq!(read_note(&root, "recreate.md").unwrap(), "NEWER_EXTERNAL");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn p0_keep_mine_expected_hash_aborts_on_intervening_write_before_publish() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "skillweaver_notes_keep_mine_race_{}_{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        let root = fs::canonicalize(&dir).unwrap();
        let path = root.join("keep.md");
        create_note_with_content(&root, "keep.md", "BACKED_UP_DISK").unwrap();
        let backed_up_hash = content_hash("BACKED_UP_DISK");

        // Simulate a concurrent external write happening between backup check and publication.
        let read_guard = fs::OpenOptions::new().read(true).open(&path).unwrap();
        let mut injected = false;
        let out = write_note_with_history_with_retry_hook(
            &root,
            "keep.md",
            "MINE_TEXT",
            Some(&backed_up_hash),
            false,
            HistoryTrigger::ManualSave,
            HistoryRequirement::BestEffort,
            |attempt| {
                if attempt == 0 && !injected {
                    injected = true;
                    let _ = fs::write(&path, "INTERVENING_EXTERNAL");
                }
            },
        );
        drop(read_guard);

        match out {
            Ok(CheckedWriteOutcome::ModifiedOnDisk { disk_md, .. }) => {
                assert_eq!(disk_md, "INTERVENING_EXTERNAL");
                assert_eq!(read_note(&root, "keep.md").unwrap(), "INTERVENING_EXTERNAL");
            }
            Ok(CheckedWriteOutcome::Saved { .. }) => {
                // On filesystems where replacing an open read handle succeeds immediately,
                // verify directly that a stale expected_hash always refuses to overwrite.
                fs::write(&path, "INTERVENING_EXTERNAL").unwrap();
                let second = write_note_with_history_checked(
                    &root,
                    "keep.md",
                    "MINE_TEXT",
                    Some(&backed_up_hash),
                    false,
                    false,
                    HistoryTrigger::ManualSave,
                    HistoryRequirement::BestEffort,
                )
                .unwrap();
                assert!(matches!(
                    second,
                    CheckedWriteOutcome::ModifiedOnDisk { ref disk_md, .. }
                        if disk_md == "INTERVENING_EXTERNAL"
                ));
                assert_eq!(read_note(&root, "keep.md").unwrap(), "INTERVENING_EXTERNAL");
            }
            other => panic!("unexpected outcome: {other:?}"),
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn create_unique_note_never_overwrites_and_falls_back_from_deleted_parent() {
        let root = std::env::temp_dir().join(format!(
            "sw-unique-note-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(root.join("Folder")).unwrap();
        let existing = create_note_with_content(&root, "Folder/Note.md", "ORIGINAL").unwrap();
        assert_eq!(existing.rel_path, "Folder/Note.md");

        let c1 =
            create_unique_note_with_content(&root, "Folder", "Note", "Conflict Copy", "COPY 1")
                .unwrap();
        let c2 =
            create_unique_note_with_content(&root, "Folder", "Note", "Conflict Copy", "COPY 2")
                .unwrap();
        let c3 =
            create_unique_note_with_content(&root, "Folder", "Note", "Conflict Copy", "COPY 3")
                .unwrap();

        assert_eq!(c1.rel_path, "Folder/Note (Conflict Copy).md");
        assert_eq!(c2.rel_path, "Folder/Note (Conflict Copy 2).md");
        assert_eq!(c3.rel_path, "Folder/Note (Conflict Copy 3).md");
        assert_eq!(read_note(&root, "Folder/Note.md").unwrap(), "ORIGINAL");
        assert_eq!(read_note(&root, &c1.rel_path).unwrap(), "COPY 1");
        assert_eq!(read_note(&root, &c2.rel_path).unwrap(), "COPY 2");
        assert_eq!(read_note(&root, &c3.rel_path).unwrap(), "COPY 3");

        let fallback = create_unique_note_with_content(
            &root,
            "DeletedFolder",
            "Note",
            "Conflict Copy",
            "FALLBACK",
        )
        .unwrap();
        assert_eq!(fallback.rel_path, "Note (Conflict Copy).md");
        assert_eq!(read_note(&root, &fallback.rel_path).unwrap(), "FALLBACK");

        let _ = fs::remove_dir_all(&root);
    }
}
