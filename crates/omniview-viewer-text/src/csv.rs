//! Read-only logical-record windows. The physical text index never depends on CSV syntax.
use crate::encoding::{decode_bytes_cow, resolve_encoding};
use encoding_rs::{Decoder, Encoding, UTF_16BE, UTF_16LE};
use omniview_core::{AppError, CancelToken};
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

const CHUNK: usize = 64 * 1024;
const STEP: usize = 2 * 1024 * 1024;
const ASSET_LIMIT: usize = 256 * 1024;
const CELL_BYTES: usize = 32 * 1024;
const MAX_COLS: usize = 512;
static NEXT_ASSET: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Deserialize, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct CsvWindowArgs {
    pub start: u64,
    pub source_line: Option<u64>,
    pub count: usize,
    pub delimiter: char,
    pub filter: String,
}
impl CsvWindowArgs {
    pub const ACTION: &'static str = "text.csv_window";
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct CsvWindowMeta {
    pub start: u64,
    pub total_records: u64,
    pub matched_records: u64,
    pub header_matches: bool,
    pub complete: bool,
    pub partial: bool,
    pub scanned_bytes: u64,
    pub asset_id: String,
}

#[derive(Clone, Debug, Serialize, Default)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct CsvRow {
    pub record: u64,
    pub line: u64,
    pub byte_offset: u64,
    pub cells: Vec<String>,
    pub incomplete: bool,
}
#[derive(Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct CsvWindowBody {
    pub header: Option<CsvRow>,
    pub rows: Vec<CsvRow>,
}

#[derive(Clone, Copy, Default, Debug)]
struct Position {
    byte: u64,
    line: u64,
    record: u64,
    matched: u64,
}

#[derive(Default, PartialEq, Eq)]
enum Field {
    #[default]
    Start,
    Plain,
    Quoted,
    AfterQuote,
}

#[derive(Default)]
struct Parser {
    state: Field,
    fields: Vec<String>,
    cell: String,
    bytes: usize,
    partial: bool,
    cr: bool,
}
impl Parser {
    fn push(&mut self, ch: char) {
        if self.bytes + ch.len_utf8() <= CELL_BYTES && self.fields.len() < MAX_COLS {
            self.cell.push(ch);
            self.bytes += ch.len_utf8();
        } else {
            self.partial = true;
        }
    }
    fn end_field(&mut self) {
        if self.fields.len() < MAX_COLS {
            self.fields.push(std::mem::take(&mut self.cell));
        } else {
            self.partial = true;
        }
        self.state = Field::Start;
    }
    fn text(&mut self, text: &str, delim: char) {
        for ch in text.chars() {
            if self.cr {
                self.push('\r');
                self.cr = false;
            }
            if ch == '\r' {
                self.cr = true;
                continue;
            }
            if ch == '"' {
                match self.state {
                    Field::Start => self.state = Field::Quoted,
                    Field::Quoted => self.state = Field::AfterQuote,
                    Field::AfterQuote => {
                        self.push('"');
                        self.state = Field::Quoted;
                    }
                    Field::Plain => self.push('"'),
                }
            } else if ch == delim && self.state != Field::Quoted {
                self.end_field();
            } else {
                if self.state == Field::AfterQuote {
                    self.partial = true;
                }
                if self.state != Field::Quoted {
                    self.state = Field::Plain;
                }
                self.push(ch);
            }
        }
    }
    fn boundary(&mut self, eof: bool, pos: Position) -> Option<CsvRow> {
        if self.cr && (self.state == Field::Quoted || eof) {
            self.push('\r');
        }
        self.cr = false;
        if self.state == Field::Quoted && !eof {
            self.push('\n');
            return None;
        }
        self.partial |= self.state == Field::Quoted;
        self.end_field();
        let fields = std::mem::take(self);
        Some(CsvRow {
            record: pos.record,
            line: pos.line,
            byte_offset: pos.byte,
            cells: fields.fields,
            incomplete: fields.partial,
        })
    }
}

struct Scanner {
    start: Position,
    cursor: u64,
    line: u64,
    parser: Parser,
    decoder: Option<Decoder>,
    scratch: String,
}
impl Scanner {
    fn at(start: Position) -> Self {
        Self {
            start,
            cursor: start.byte,
            line: start.line,
            parser: Parser::default(),
            decoder: None,
            scratch: String::new(),
        }
    }

    // Raw LF is unambiguous in the supported ASCII-compatible encodings; UTF-16 uses
    // aligned code units. Decode each physical line as the text viewer does, keeping
    // decoder state across byte chunks and CSV field state across physical lines.
    fn scan(
        &mut self,
        mut raw: &[u8],
        eof: bool,
        syntax: &Syntax,
        mut emit: impl FnMut(Position, Position, CsvRow),
    ) {
        let wide = syntax.enc == UTF_16LE || syntax.enc == UTF_16BE;
        let newline = if syntax.enc == UTF_16LE {
            [10, 0]
        } else {
            [0, 10]
        };
        while !raw.is_empty() {
            let lf = if wide {
                raw.as_chunks::<2>()
                    .0
                    .iter()
                    .position(|p| *p == newline)
                    .map(|i| 2 * i)
            } else {
                memchr::memchr(b'\n', raw)
            };
            let n = lf.unwrap_or(raw.len());
            let final_segment = lf.is_some() || eof;
            if final_segment && self.decoder.is_none() {
                let s = decode_bytes_cow(&raw[..n], syntax.enc, self.cursor == 0);
                self.parser.text(&s, syntax.delim);
            } else {
                let decoder = self.decoder.get_or_insert_with(|| {
                    if self.cursor == 0 {
                        syntax.enc.new_decoder_with_bom_removal()
                    } else {
                        syntax.enc.new_decoder_without_bom_handling()
                    }
                });
                self.scratch.clear();
                self.scratch
                    .reserve(decoder.max_utf8_buffer_length(n).expect("bounded chunk"));
                let (_, consumed, _) =
                    decoder.decode_to_string(&raw[..n], &mut self.scratch, final_segment);
                debug_assert_eq!(consumed, n);
                self.parser.text(&self.scratch, syntax.delim);
                if final_segment {
                    self.decoder = None;
                }
            }
            let consumed = n + if lf.is_some() {
                if wide {
                    2
                } else {
                    1
                }
            } else {
                0
            };
            self.cursor += consumed as u64;
            raw = &raw[consumed..];
            if lf.is_some() || eof {
                self.line += 1;
                if let Some(mut row) = self.parser.boundary(lf.is_none(), self.start) {
                    // Oversized raw records are represented by a single skippable span.
                    // Never allocate/replay a giant record on random seeks.
                    if self.cursor - self.start.byte > CHUNK as u64 {
                        row.incomplete = true;
                        row.cells.clear();
                    }
                    let hit = syntax.matches(&row);
                    let next = Position {
                        byte: self.cursor,
                        line: self.line,
                        record: self.start.record + 1,
                        matched: self.start.matched + u64::from(hit),
                    };
                    emit(self.start, next, row);
                    self.start = next;
                }
            }
        }
        // A quoted LF immediately before EOF is content, not a record terminator.
        if eof && self.cursor > self.start.byte {
            let mut row = self.parser.boundary(true, self.start).expect("EOF");
            if self.cursor - self.start.byte > CHUNK as u64 {
                row.incomplete = true;
                row.cells.clear();
            }
            let next = Position {
                byte: self.cursor,
                line: self.line + 1,
                record: self.start.record + 1,
                matched: self.start.matched + u64::from(syntax.matches(&row)),
            };
            emit(self.start, next, row);
            self.start = next;
        }
    }
}

struct Syntax {
    enc: &'static Encoding,
    delim: char,
    needle: String,
}
impl Syntax {
    fn matches(&self, row: &CsvRow) -> bool {
        self.needle.is_empty()
            || row
                .cells
                .iter()
                .any(|c| c.to_lowercase().contains(&self.needle))
    }
}
struct Block {
    start: Position,
    end: Position,
    partial: bool,
}

pub(crate) struct CsvIndex {
    revision: u64,
    syntax: Syntax,
    scanner: Scanner,
    blocks: Vec<Block>,
    header: Option<CsvRow>,
    partial: bool,
    asset: Option<(String, Arc<[u8]>)>,
}

impl CsvIndex {
    /// The last block may end at a synthetic EOF (including an unclosed field).
    /// Keep the completed prefix, but reparse that block and any pending record.
    pub fn appended(&mut self, rev: u64, old_size: u64) {
        self.revision = rev;
        self.asset = None;
        if self.scanner.cursor == old_size {
            if let Some(last) = self.blocks.pop() {
                self.scanner = Scanner::at(last.start);
                if last.start.record == 0 {
                    self.header = None;
                }
                self.partial = self.blocks.iter().any(|b| b.partial);
            }
        }
    }
    pub fn new(revision: u64, encoding: &str, delim: char, needle: String) -> Self {
        Self {
            revision,
            syntax: Syntax {
                enc: resolve_encoding(encoding),
                delim,
                needle,
            },
            scanner: Scanner::at(Position::default()),
            blocks: Vec::new(),
            header: None,
            partial: false,
            asset: None,
        }
    }
    pub fn same(&self, rev: u64, delim: char, needle: &str) -> bool {
        self.revision == rev && self.syntax.delim == delim && self.syntax.needle == needle
    }
    pub fn asset(&self, rev: u64, id: &str) -> Option<Arc<[u8]>> {
        self.asset
            .as_ref()
            .filter(|(key, _)| self.revision == rev && key == id)
            .map(|(_, v)| Arc::clone(v))
    }
    pub fn window(
        &mut self,
        size: u64,
        args: &CsvWindowArgs,
        cancel: &CancelToken,
        mut read: impl FnMut(u64, usize) -> Result<Vec<u8>, AppError>,
    ) -> Result<CsvWindowMeta, AppError> {
        let first = self.scanner.cursor == 0;
        let until = size.min(
            self.scanner
                .cursor
                .saturating_add(if first { CHUNK } else { STEP } as u64),
        );
        let check = || {
            if cancel.is_cancelled() {
                Err(AppError::internal("csv_cancelled"))
            } else {
                Ok(())
            }
        };
        check()?;
        while self.scanner.cursor < until {
            check()?;
            let offset = self.scanner.cursor;
            let n = (until - offset).min(CHUNK as u64) as usize;
            let buf = read(offset, n)?;
            if buf.len() != n {
                return Err(AppError::internal("csv_changed"));
            }
            self.scanner.scan(
                &buf,
                offset + n as u64 == size,
                &self.syntax,
                |start, end, row| {
                    let partial = row.incomplete;
                    if row.incomplete {
                        self.partial = true;
                    }
                    if row.record == 0 {
                        self.header = Some(row);
                    }
                    if let Some(last) = self.blocks.last_mut() {
                        if end.byte - last.start.byte <= CHUNK as u64
                            && end.record - last.start.record <= 256
                        {
                            last.end = end;
                            last.partial |= partial;
                            return;
                        }
                    }
                    self.blocks.push(Block {
                        start,
                        end,
                        partial,
                    });
                },
            );
        }
        let total = self.scanner.start;
        let count = args.count.clamp(1, 128);
        let complete = self.scanner.cursor == size;
        let header_matches = self.header.as_ref().is_some_and(|r| self.syntax.matches(r));
        let mut body = CsvWindowBody {
            header: self.header.clone(),
            rows: Vec::new(),
        };
        let mut left =
            ASSET_LIMIT - serde_json::to_vec(&body).expect("csv header").len() - 128 * 128;
        let mut wanted = args.start;
        if complete && args.source_line.is_none() {
            wanted = wanted.min(total.matched.saturating_sub(1));
        }
        let mut anchor = args.source_line.map(|n| {
            if complete {
                n.min(total.line.saturating_sub(1))
            } else {
                n
            }
        });
        let mut index = self
            .blocks
            .partition_point(|b| anchor.map_or(b.end.matched <= wanted, |ln| b.end.line <= ln));
        let mut start = wanted;
        while let Some(block) = self.blocks.get(index) {
            check()?;
            let mut take = |pos: Position, end: Position, mut row: CsvRow| {
                if let Some(line) = anchor {
                    if line >= end.line {
                        return;
                    }
                    anchor = None;
                    wanted = pos.matched;
                    start = wanted;
                }
                if pos.matched < wanted || pos.matched == end.matched || body.rows.len() == count {
                    return;
                }
                let used = serde_json::to_vec(&row).expect("csv row").len() + 1;
                if used > left {
                    row.cells.clear();
                    row.incomplete = true;
                } else {
                    left -= used;
                }
                body.rows.push(row);
            };
            let span = block.end.byte - block.start.byte;
            if span > CHUNK as u64 {
                take(
                    block.start,
                    block.end,
                    CsvRow {
                        record: block.start.record,
                        line: block.start.line,
                        byte_offset: block.start.byte,
                        incomplete: true,
                        ..Default::default()
                    },
                );
            } else {
                let buf = read(block.start.byte, span as usize)?;
                if buf.len() != span as usize {
                    return Err(AppError::internal("csv_changed"));
                }
                Scanner::at(block.start).scan(&buf, block.end.byte == size, &self.syntax, take);
            }
            if body.rows.len() == count {
                break;
            }
            // Binary skip even a very wide gap between two matching records.
            index += 1;
            index += self.blocks[index..].partition_point(|b| b.end.matched == block.end.matched);
        }
        let bytes = serde_json::to_vec(&body).expect("csv window");
        if bytes.len() > ASSET_LIMIT {
            return Err(AppError::internal("csv_window_budget"));
        }
        check()?;
        let id = NEXT_ASSET.fetch_add(1, Ordering::Relaxed).to_string();
        self.asset = Some((id.clone(), Arc::from(bytes)));
        Ok(CsvWindowMeta {
            start,
            total_records: total.record,
            matched_records: total.matched,
            header_matches,
            complete,
            partial: self.partial,
            scanned_bytes: self.scanner.cursor,
            asset_id: id,
        })
    }
}

#[cfg(test)]
mod tests;
