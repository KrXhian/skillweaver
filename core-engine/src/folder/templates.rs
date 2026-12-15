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

use super::properties::{read_folder_properties, render_properties_yaml};
use super::{
    cleanup_empty_meta_dirs, join_rel, resolve_folder_dir, templates_dir_path, FolderTemplate,
    SKILLWEAVER_META_DIR, TEMPLATES_DIR,
};
use crate::ai::{format_skill_markdown, parse_skill_markdown, sanitize_skill_slug};
use crate::fs_util::write_atomic;
use crate::vault::{create_note_with_content, display_path_string, CreatedNoteOutcome};
use std::fs;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

fn validate_template_file_name(raw_name: &str) -> Result<String, String> {
    let trimmed = raw_name.trim();
    if trimmed.is_empty() {
        return Err("Template filename cannot be empty".to_string());
    }
    if trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains('\0')
        || trimmed.contains("..")
        || trimmed.starts_with('.')
    {
        return Err(format!("Invalid template filename: {trimmed}"));
    }
    let with_ext = if trimmed.to_ascii_lowercase().ends_with(".md") {
        trimmed.to_string()
    } else {
        format!("{trimmed}.md")
    };
    if with_ext.len() <= 3 {
        return Err("Template filename must have a valid stem".to_string());
    }
    Ok(with_ext)
}

/// Lists all Markdown templates in `<folder>/.skillweaver/templates/*.md`.
pub fn read_folder_templates(
    folder_dir: &Path,
    folder_rel: &str,
) -> Result<Vec<FolderTemplate>, String> {
    let dir = templates_dir_path(folder_dir);
    if !dir.is_dir() {
        return Ok(Vec::new());
    }

    let read_dir = fs::read_dir(&dir)
        .map_err(|e| format!("Failed to read templates directory {}: {e}", dir.display()))?;
    let mut templates = Vec::new();

    for entry_res in read_dir {
        let Ok(entry) = entry_res else {
            continue;
        };
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let file_name = entry.file_name().to_string_lossy().to_string();
        if file_name.starts_with('.') || !file_name.to_ascii_lowercase().ends_with(".md") {
            continue;
        }
        let Ok(raw) = fs::read_to_string(&path) else {
            continue;
        };
        let stem = path
            .file_stem()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| file_name.clone());
        let parsed = parse_skill_markdown(&raw, &stem);
        let rel_path = join_rel(
            folder_rel,
            &format!("{SKILLWEAVER_META_DIR}/{TEMPLATES_DIR}/{file_name}"),
        );
        templates.push(FolderTemplate {
            file_name,
            rel_path,
            name: parsed.name,
            description: parsed.description,
            body: parsed.body,
        });
    }

    templates.sort_by(|a, b| {
        a.name
            .to_ascii_lowercase()
            .cmp(&b.name.to_ascii_lowercase())
            .then_with(|| {
                a.file_name
                    .to_ascii_lowercase()
                    .cmp(&b.file_name.to_ascii_lowercase())
            })
    });

    Ok(templates)
}

/// Creates or updates a local template under `<folder>/.skillweaver/templates/`.
pub fn save_folder_template(
    folder_dir: &Path,
    folder_rel: &str,
    file_name: Option<&str>,
    name: &str,
    description: &str,
    body: &str,
) -> Result<FolderTemplate, String> {
    let clean_name = name.trim();
    if clean_name.is_empty() {
        return Err("Template name cannot be empty".to_string());
    }

    let resolved_file_name = match file_name.map(str::trim).filter(|s| !s.is_empty()) {
        Some(existing) => validate_template_file_name(existing)?,
        None => {
            let slug = sanitize_skill_slug(clean_name)?;
            format!("{slug}.md")
        }
    };

    let dir = templates_dir_path(folder_dir);
    fs::create_dir_all(&dir).map_err(|e| {
        format!(
            "Failed to create templates directory {}: {e}",
            dir.display()
        )
    })?;

    let target_path = dir.join(&resolved_file_name);
    let clean_desc = description.replace(['\r', '\n'], " ").trim().to_string();
    let formatted = format_skill_markdown(clean_name, &clean_desc, body);

    write_atomic(&target_path, formatted.as_bytes()).map_err(|e| {
        format!(
            "Failed to save template {}: {e}",
            display_path_string(&target_path)
        )
    })?;

    let parsed = parse_skill_markdown(&formatted, &resolved_file_name);
    Ok(FolderTemplate {
        rel_path: join_rel(
            folder_rel,
            &format!("{SKILLWEAVER_META_DIR}/{TEMPLATES_DIR}/{resolved_file_name}"),
        ),
        file_name: resolved_file_name,
        name: parsed.name,
        description: parsed.description,
        body: parsed.body,
    })
}

/// Deletes a template file inside `<folder>/.skillweaver/templates/`.
pub fn delete_folder_template(folder_dir: &Path, file_name: &str) -> Result<(), String> {
    let valid_name = validate_template_file_name(file_name)?;
    let path = templates_dir_path(folder_dir).join(&valid_name);
    if path.is_file() {
        fs::remove_file(&path).map_err(|e| {
            format!(
                "Failed to delete template {}: {e}",
                display_path_string(&path)
            )
        })?;
    }
    cleanup_empty_meta_dirs(folder_dir);
    Ok(())
}

fn today_iso_date() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let days = secs / 86_400;
    let z = i64::try_from(days).unwrap_or(0) + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}-{m:02}-{d:02}")
}

/// Creates a new note inside `folder_rel`, applying folder properties and an optional template,
/// using crash-atomic no-overwrite publication and returning the full creation outcome.
pub fn create_note_from_template_detailed(
    root: &Path,
    folder_rel: &str,
    note_name: &str,
    template_file_name: Option<&str>,
) -> Result<CreatedNoteOutcome, String> {
    let (norm_folder, folder_dir, _) = resolve_folder_dir(root, folder_rel)?;
    let trimmed_name = note_name.trim();
    if trimmed_name.is_empty()
        || trimmed_name.contains('/')
        || trimmed_name.contains('\\')
        || trimmed_name.contains("..")
        || trimmed_name.contains('\0')
    {
        return Err("Invalid note name".to_string());
    }

    let title_clean = if trimmed_name.to_ascii_lowercase().ends_with(".md") {
        trimmed_name[..trimmed_name.len() - 3].trim()
    } else {
        trimmed_name
    };
    if title_clean.is_empty() {
        return Err("Invalid note name".to_string());
    }

    let props = read_folder_properties(&folder_dir)?;
    let mut expanded_body = String::new();

    if let Some(tpl_name) = template_file_name.map(str::trim).filter(|s| !s.is_empty()) {
        let valid_tpl = validate_template_file_name(tpl_name)?;
        let tpl_path = templates_dir_path(&folder_dir).join(&valid_tpl);
        let raw_tpl = fs::read_to_string(&tpl_path).map_err(|e| {
            format!(
                "Failed to read template {}: {e}",
                display_path_string(&tpl_path)
            )
        })?;
        let parsed = parse_skill_markdown(&raw_tpl, &valid_tpl);
        let today = today_iso_date();
        expanded_body = parsed
            .body
            .replace("{{title}}", title_clean)
            .replace("{{date}}", &today)
            .trim()
            .to_string();
    }

    let mut content = String::new();
    if !props.is_empty() {
        content.push_str("---\n");
        content.push_str(&render_properties_yaml(&props));
        content.push_str("---\n\n");
    }
    if !expanded_body.is_empty() {
        content.push_str(&expanded_body);
        content.push('\n');
    }

    let rel_input = join_rel(&norm_folder, title_clean);
    create_note_with_content(root, &rel_input, &content)
}

/// Creates a new note inside `folder_rel`, applying folder properties and an optional template.
pub fn create_note_from_template(
    root: &Path,
    folder_rel: &str,
    note_name: &str,
    template_file_name: Option<&str>,
) -> Result<String, String> {
    let outcome =
        create_note_from_template_detailed(root, folder_rel, note_name, template_file_name)?;
    if let Some(err) = outcome.sidecar_error {
        return Err(err);
    }
    Ok(outcome.rel_path)
}
