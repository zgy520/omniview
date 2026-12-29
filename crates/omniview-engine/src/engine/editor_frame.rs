//! Transport adapter shared by the desktop shell and the isolated contract runner.
//! `OVE1 | u32le metadata length | JSON metadata | (u32le length | UTF-8)*`.
//! Each request has one segment (empty for open/restore). Reply segments follow
//! the DTO's document, diff row or diagnostic order. No text is JSON-escaped.
use super::OmniViewEngine;
use omniview_core::editor::*;
use omniview_core::{AppError, ErrorCode};
use serde::Serialize;
use serde_json::Value;

pub const MAGIC: &str = "OVE1";
pub const MAX_METADATA: usize = 256 * 1024;
// UTF-16 and GB18030 files may expand when decoded into the UTF-8 buffer.
// The editor still checks its 16 MiB disk, format and recovery limits.
pub const MAX_INPUT: usize = 2 * MAX_LIGHTWEIGHT_EDIT_BYTES as usize;
pub const MAX_OUTPUT: usize = 2 * MAX_INPUT;
pub const COMMANDS: [&str; 9] = [
    EditorOpenFileArgs::COMMAND,
    EditorCreateDraftArgs::COMMAND,
    EditorSaveArgs::COMMAND,
    EditorSaveAsArgs::COMMAND,
    EditorDiffWithDiskArgs::COMMAND,
    EditorRecoveryWriteArgs::COMMAND,
    EditorValidateConfigArgs::COMMAND,
    EditorFormatJsonArgs::COMMAND,
    EditorRenderMarkdownArgs::COMMAND,
];

fn invalid() -> AppError {
    AppError::internal("invalid_editor_frame")
}

fn too_large(limit: usize) -> AppError {
    AppError::new(
        ErrorCode::InternalError,
        serde_json::json!({"reason":"file_too_large", "limit_bytes":limit}),
        true,
    )
}

fn segment<'a>(bytes: &mut &'a [u8], limit: usize) -> Result<&'a [u8], AppError> {
    let (len, tail) = bytes.split_at_checked(4).ok_or_else(invalid)?;
    let len = u32::from_le_bytes(len.try_into().map_err(|_| invalid())?) as usize;
    if len > limit {
        return Err(too_large(limit));
    }
    let (part, rest) = tail.split_at_checked(len).ok_or_else(invalid)?;
    *bytes = rest;
    Ok(part)
}

pub struct Request {
    command: &'static str,
    metadata: Value,
    body: Vec<u8>,
}

pub struct Reply {
    pub bytes: Vec<u8>,
    pub opened_draft: Option<String>,
}

impl Request {
    pub fn decode(command: &str, raw: &[u8]) -> Result<Self, AppError> {
        let command = *COMMANDS
            .iter()
            .find(|&&s| s == command)
            .ok_or_else(invalid)?;
        let mut input = raw.strip_prefix(MAGIC.as_bytes()).ok_or_else(invalid)?;
        let metadata: Value =
            serde_json::from_slice(segment(&mut input, MAX_METADATA)?).map_err(|_| invalid())?;
        let body = segment(&mut input, MAX_INPUT)?;
        if !input.is_empty()
            || !metadata.is_object()
            || metadata.get("content").is_some()
            || metadata.get("initialText").is_some()
            || (command == EditorOpenFileArgs::COMMAND && !body.is_empty())
            || (command == EditorCreateDraftArgs::COMMAND
                && !metadata["recoveryDraftId"].is_null()
                && !body.is_empty())
        {
            return Err(invalid());
        }
        Ok(Self {
            command,
            metadata,
            // Tauri lends the request; take one owned buffer into the worker.
            body: body.to_vec(),
        })
    }

    pub fn required_draft(&self) -> Result<Option<&str>, AppError> {
        match self.command {
            EditorSaveArgs::COMMAND
            | EditorSaveAsArgs::COMMAND
            | EditorDiffWithDiskArgs::COMMAND
            | EditorRecoveryWriteArgs::COMMAND => self.metadata["draftId"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(Some)
                .ok_or_else(invalid),
            _ => Ok(None),
        }
    }

    pub fn recovery_id(&self) -> Option<&str> {
        if self.command == EditorCreateDraftArgs::COMMAND {
            self.metadata["recoveryDraftId"].as_str()
        } else {
            None
        }
    }

    pub fn execute(self, engine: &OmniViewEngine) -> Result<Reply, AppError> {
        let mut args = self.metadata;
        let text = String::from_utf8(self.body).map_err(|_| invalid())?;
        if self.command == EditorCreateDraftArgs::COMMAND {
            if args["recoveryDraftId"].is_null() {
                args["initialText"] = Value::String(text);
            }
        } else if self.command != EditorOpenFileArgs::COMMAND {
            args["content"] = Value::String(text);
        }
        fn decode<T: serde::de::DeserializeOwned>(args: Value) -> Result<T, AppError> {
            serde_json::from_value(args).map_err(|_| invalid())
        }
        match self.command {
            EditorOpenFileArgs::COMMAND | EditorCreateDraftArgs::COMMAND => {
                let mut snap = if self.command == EditorOpenFileArgs::COMMAND {
                    engine.editor_open_file_args(decode(args)?)?
                } else {
                    engine.editor_create_draft_args(decode(args)?)?
                };
                let body = std::mem::take(&mut snap.content);
                let mut reply = match encode(&snap, &[body]) {
                    Ok(reply) => reply,
                    Err(error) => {
                        let _ = engine.editor_close_draft_args(EditorCloseDraftArgs {
                            draft_id: snap.draft_id,
                        });
                        return Err(error);
                    }
                };
                reply.opened_draft = Some(snap.draft_id);
                Ok(reply)
            }
            EditorSaveArgs::COMMAND | EditorSaveAsArgs::COMMAND => {
                let mut saved = if self.command == EditorSaveArgs::COMMAND {
                    engine.editor_save_args(decode(args)?)?
                } else {
                    engine.editor_save_as_args(decode(args)?)?
                };
                let texts = take_rows(&mut saved.conflict_diff);
                encode(&saved, &texts)
            }
            EditorDiffWithDiskArgs::COMMAND => {
                let mut diff = engine.editor_diff_with_disk_args(decode(args)?)?;
                let texts = take_rows(&mut diff.rows);
                encode(&diff, &texts)
            }
            EditorRecoveryWriteArgs::COMMAND => {
                engine.editor_write_recovery_args(decode(args)?)?;
                encode(&(), &[])
            }
            EditorValidateConfigArgs::COMMAND => {
                let mut result = engine.editor_validate_config_args(decode(args)?)?;
                let messages: Vec<_> = result
                    .diagnostics
                    .iter_mut()
                    .map(|d| std::mem::take(&mut d.message))
                    .collect();
                encode(&result, &messages)
            }
            EditorFormatJsonArgs::COMMAND => {
                let mut result = engine.editor_format_json_args(decode(args)?)?;
                let body = std::mem::take(&mut result.formatted);
                encode(&result, &[body])
            }
            EditorRenderMarkdownArgs::COMMAND => {
                let mut result = engine.editor_render_markdown_preview_args(decode(args)?)?;
                let body = std::mem::take(&mut result.html);
                encode(&result, &[body])
            }
            _ => Err(invalid()),
        }
    }
}

fn take_rows(rows: &mut [EditorDiffRow]) -> Vec<String> {
    rows.iter_mut()
        .map(|r| std::mem::take(&mut r.text))
        .collect()
}

fn encode(metadata: &impl Serialize, segments: &[String]) -> Result<Reply, AppError> {
    let meta = serde_json::to_vec(metadata).map_err(|_| invalid())?;
    if meta.len() > MAX_METADATA {
        return Err(too_large(MAX_METADATA));
    }
    let mut size = MAGIC.len() + 4 + meta.len();
    for segment in segments {
        size = size
            .checked_add(4 + segment.len())
            .filter(|&n| n <= MAX_OUTPUT)
            .ok_or_else(|| too_large(MAX_OUTPUT))?;
    }
    let mut bytes = Vec::with_capacity(size);
    bytes.extend_from_slice(MAGIC.as_bytes());
    bytes.extend_from_slice(&(meta.len() as u32).to_le_bytes());
    bytes.extend_from_slice(&meta);
    for text in segments {
        bytes.extend_from_slice(&(text.len() as u32).to_le_bytes());
        bytes.extend_from_slice(text.as_bytes());
    }
    Ok(Reply {
        bytes,
        opened_draft: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_limits_lengths_and_ownership_are_checked_before_dispatch() {
        let cmd = EditorSaveArgs::COMMAND;
        let frame = encode(&serde_json::json!({"draftId":"mine"}), &["中文🙂".into()])
            .unwrap()
            .bytes;
        let parsed = Request::decode(cmd, &frame).unwrap();
        assert_eq!(parsed.required_draft().unwrap(), Some("mine"));
        assert_eq!(parsed.body, "中文🙂".as_bytes());
        for end in 0..frame.len() {
            assert!(Request::decode(cmd, &frame[..end]).is_err());
        }
        for index in [0, 4, frame.len() - parsed.body.len() - 4] {
            let mut bad = frame.clone();
            bad[index..index + 4].fill(255);
            assert!(Request::decode(cmd, &bad).is_err());
        }
        let injected = encode(&serde_json::json!({"content":"x"}), &[String::new()]).unwrap();
        assert!(Request::decode(cmd, &injected.bytes).is_err());
        let mut trailing = frame;
        trailing.push(0);
        assert!(Request::decode(cmd, &trailing).is_err());
    }
}
