use super::*;

fn window_args(delimiter: char, filter: &str) -> CsvWindowArgs {
    CsvWindowArgs {
        start: 0,
        source_line: None,
        count: 128,
        delimiter,
        filter: filter.to_string(),
        sort_col: None,
        sort_dir: None,
        has_header: None,
        stats_col: None,
        number_format: None,
        collation_locale: None,
    }
}

fn sorted_args(delimiter: char, col: usize, dir: CsvSortDirection) -> CsvWindowArgs {
    CsvWindowArgs {
        sort_col: Some(col),
        sort_dir: Some(dir),
        has_header: Some(true),
        ..window_args(delimiter, "")
    }
}

fn body_of(index: &CsvIndex, meta: &CsvWindowMeta) -> serde_json::Value {
    let bytes = index
        .asset(index.revision, &meta.asset_id)
        .expect("window asset");
    assert!(bytes.len() <= ASSET_LIMIT);
    serde_json::from_slice(&bytes).unwrap()
}

/// One request that computes sorts and statistics before answering.
fn request(index: &mut CsvIndex, input: &[u8], args: &CsvWindowArgs) -> CsvWindowMeta {
    let collation = CollationService::fallback_only();
    index
        .window(
            input.len() as u64,
            args,
            &CancelToken::new(),
            Heavy::Inline(&collation),
            |off, len| Ok(input[off as usize..off as usize + len].to_vec()),
        )
        .unwrap()
        .meta
}

/// One request that leaves sorts and statistics to the returned work.
fn request_deferred(
    index: &mut CsvIndex,
    input: &[u8],
    args: &CsvWindowArgs,
) -> (CsvWindowMeta, Vec<Work>) {
    let outcome = index
        .window(
            input.len() as u64,
            args,
            &CancelToken::new(),
            Heavy::Deferred,
            |off, len| Ok(input[off as usize..off as usize + len].to_vec()),
        )
        .unwrap();
    (outcome.meta, outcome.work)
}

fn run(work: Work, input: &[u8]) -> Finished {
    work.run(&CollationService::fallback_only(), &mut |off, len| {
        Ok(input[off as usize..off as usize + len].to_vec())
    })
}

fn read(
    index: &mut CsvIndex,
    input: &[u8],
    anchor: Option<u64>,
    start: u64,
) -> (CsvWindowMeta, serde_json::Value) {
    let args = CsvWindowArgs {
        start,
        source_line: anchor,
        ..window_args(index.syntax.delim, &index.syntax.needle.clone())
    };
    let meta = request(index, input, &args);
    let body = body_of(index, &meta);
    (meta, body)
}

fn read_full(
    index: &mut CsvIndex,
    input: &[u8],
    args: CsvWindowArgs,
) -> (CsvWindowMeta, serde_json::Value) {
    let mut meta = request(index, input, &args);
    while !meta.complete {
        meta = request(index, input, &args);
    }
    let body = body_of(index, &meta);
    (meta, body)
}

/// The first cell of every row of a window.
fn first_cells(body: &serde_json::Value) -> Vec<String> {
    body["rows"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["cells"][0].as_str().unwrap().to_string())
        .collect()
}

#[test]
fn sorted_bookmark_locates_multiline_record_by_original_line() {
    let input = b"name,value\nfirst,3\n\"more\ntext\",2\nlast,1\n";
    let mut idx = CsvIndex::new(1, "UTF-8", ',', String::new());
    for line in [2, 3] {
        let (meta, body) = read_full(
            &mut idx,
            input,
            CsvWindowArgs {
                source_line: Some(line),
                count: 1,
                ..sorted_args(',', 1, CsvSortDirection::Asc)
            },
        );
        assert_eq!(meta.start, 1);
        assert_eq!(body["rows"][0]["line"], 2);
        assert_eq!(body["rows"][0]["cells"][0], "more\ntext");
    }
}

#[test]
fn sorted_source_line_in_filtered_later_block_without_trailing_newline() {
    let mut input = b"name\tscore\r\n".to_vec();
    input.extend(b"ignore\t0\r\nkeep\t1\r\n".repeat(300));
    input.extend_from_slice(b"\"keep\r\nlast\"\t2");
    let mut index = CsvIndex::new(1, "UTF-8", '\t', "keep".into());
    let (meta, body) = read_full(
        &mut index,
        &input,
        CsvWindowArgs {
            filter: "keep".into(),
            source_line: Some(602),
            count: 1,
            ..sorted_args('\t', 1, CsvSortDirection::Asc)
        },
    );
    assert_eq!(meta.sort_status, CsvSortStatus::Applied);
    assert_eq!(meta.start, 300);
    assert_eq!(body["rows"][0]["line"], 601);
    assert_eq!(body["rows"][0]["record"], 601);
}

#[test]
fn append_reopens_last_record_and_expires_the_old_asset() {
    let mut data = b"id,note\n".repeat(600);
    data.extend_from_slice(b"42,\"one\n");
    let mut idx = CsvIndex::new(1, "UTF-8", ',', String::new());
    let (before, _) = read(&mut idx, &data, None, 600);
    assert!(before.complete && before.partial);
    idx.appended(2, data.len() as u64);
    assert!(idx.asset(1, &before.asset_id).is_none());
    assert!(idx.scanner.cursor > 0);
    data.extend_from_slice(b"two\"\r\n");
    let a = CsvWindowArgs {
        start: 600,
        count: 1,
        ..window_args(',', "")
    };
    let m = request(&mut idx, &data, &a);
    assert!(m.complete && !m.partial);
    assert_eq!(m.total_records, 601);
    let b = body_of(&idx, &m);
    assert_eq!(b["rows"][0]["cells"][1], "one\ntwo");
}

#[test]
fn cancellation_between_chunks_can_resume_without_duplicates() {
    let input = b"1,x\n".repeat(CHUNK * 2);
    let mut idx = CsvIndex::new(1, "UTF-8", ',', String::new());
    let initial = read(&mut idx, &input, None, 0).0;
    let token = CancelToken::new();
    let args = CsvWindowArgs {
        count: 5,
        ..window_args(',', "")
    };
    let collation = CollationService::fallback_only();
    assert!(idx
        .window(
            input.len() as u64,
            &args,
            &token,
            Heavy::Inline(&collation),
            |off, n| {
                token.cancel();
                Ok(input[off as usize..off as usize + n].to_vec())
            }
        )
        .is_err());
    assert!(idx.asset(1, &initial.asset_id).is_some());
    let (m, b) = read(&mut idx, &input, None, 3);
    assert!(m.complete);
    assert_eq!(m.total_records, (CHUNK * 2) as u64);
    assert_eq!(b["rows"][0]["record"], 3);
}

#[test]
fn multiline_encodings_anchors_filter_and_exact_line_endings() {
    for delim in [',', ';', '\t'] {
        let s = "\"first\nheader\"|note\r\n1|\"中\r\n\"\"二\"\"\n二\"\r\n2|end"
            .replace('|', &delim.to_string());
        for enc in ["UTF-8", "UTF-16LE", "UTF-16BE", "GB18030"] {
            let raw: Vec<u8> = match enc {
                "UTF-16LE" => [0xff, 0xfe]
                    .into_iter()
                    .chain(s.encode_utf16().flat_map(u16::to_le_bytes))
                    .collect(),
                "UTF-16BE" => [0xfe, 0xff]
                    .into_iter()
                    .chain(s.encode_utf16().flat_map(u16::to_be_bytes))
                    .collect(),
                _ => resolve_encoding(enc).encode(&s).0.into_owned(),
            };
            for filter in ["", "二"] {
                let mut idx = CsvIndex::new(1, enc, delim, filter.into());
                let (m, b) = read(&mut idx, &raw, Some(3), 0);
                assert!(m.complete);
                assert_eq!(m.total_records, 3);
                assert_eq!(m.matched_records, if filter.is_empty() { 3 } else { 1 });
                assert_eq!(b["header"]["cells"][0], "first\nheader");
                assert_eq!(b["rows"][0]["line"], 2);
                assert_eq!(b["rows"][0]["record"], 1);
                assert_eq!(
                    b["rows"][0]["cells"],
                    serde_json::json!(["1", "中\r\n\"二\"\n二"])
                );
            }
        }
    }
}
#[test]
fn scanner_resumes_at_every_chunk_boundary() {
    let input = "a,b\r\n1,\"é\r\n\"\"x\"\"\"\r\n\r\n2,\"open\n";
    for chunk in 1..input.len() {
        let mut scan = Scanner::at(Position::default());
        let mut rows = Vec::new();
        let syntax = Syntax::new(encoding_rs::UTF_8, ',', String::new());
        let mut chunks = input.as_bytes().chunks(chunk).peekable();
        while let Some(buf) = chunks.next() {
            scan.scan(buf, chunks.peek().is_none(), &syntax, |_, _, r, _| {
                rows.push(r)
            });
        }
        assert_eq!(rows.len(), 4);
        assert_eq!(rows[1].cells, ["1", "é\r\n\"x\""]);
        assert_eq!(rows[2].cells, [""]);
        assert!(rows[3].incomplete);
        assert_eq!(rows[3].cells, ["2", "open\n"]);
    }
}
#[test]
fn a_scanner_for_one_column_sees_what_the_full_scanner_sees_of_that_column() {
    // Quoted line breaks and quotes, an empty record, a record with too few cells, a cell
    // past the byte limit, a record with too many columns, and an unclosed last record.
    let mut input = String::from("a,b,c\r\n1,\"é\r\n\"\"x\"\"\",3\r\n\r\n,only\n");
    input.push_str(&format!("4,{},6\n", "y".repeat(CELL_BYTES + 10)));
    input.push_str(&format!("{}\n", vec!["w"; MAX_COLS + 3].join(",")));
    input.push_str("7,\"open\n");
    let syntax = Syntax::new(encoding_rs::UTF_8, ',', String::new());
    type Seen = (u64, u64, u64, u64, bool, bool, usize, Option<String>);
    let scan_with = |mut scanner: Scanner, chunk: usize, col: usize| -> Vec<Seen> {
        let mut seen = Vec::new();
        let mut chunks = input.as_bytes().chunks(chunk).peekable();
        while let Some(buf) = chunks.next() {
            scanner.scan(
                buf,
                chunks.peek().is_none(),
                &syntax,
                |start, end, row, oversized| {
                    seen.push((
                        start.byte,
                        end.byte,
                        end.line,
                        end.matched,
                        row.incomplete,
                        oversized,
                        row.cells.len(),
                        row.cells.get(col).cloned(),
                    ));
                },
            );
        }
        seen
    };
    for chunk in [1, 7, 4096, input.len()] {
        for col in 0..4 {
            let full = scan_with(Scanner::at(Position::default()), chunk, col);
            let one = scan_with(Scanner::for_column(Position::default(), col), chunk, col);
            assert_eq!(full.len(), 7, "chunk {chunk}");
            assert_eq!(one, full, "chunk {chunk}, column {col}");
        }
    }

    // The other cells really are dropped, which is where the saving comes from.
    let mut cells = Vec::new();
    Scanner::for_column(Position::default(), 1).scan(
        b"x,keep,z\n",
        true,
        &syntax,
        |_, _, row, _| cells = row.cells,
    );
    assert_eq!(cells, ["", "keep", ""]);
}

#[test]
fn giant_record_progress_and_sparse_replay_preserve_following_record() {
    let mut input = b"name,note\n1,\"".to_vec();
    input.extend(std::iter::repeat_n(b'x', STEP + CHUNK));
    input.extend_from_slice(b"\nend\"\n2,last");
    let mut idx = CsvIndex::new(1, "UTF-8", ',', String::new());
    let (mut m, _) = read(&mut idx, &input, Some(2), 0);
    assert!(!m.complete);
    while !m.complete {
        m = read(&mut idx, &input, Some(2), 0).0;
    }
    let (_, b) = read(&mut idx, &input, Some(2), 0);
    assert_eq!(b["rows"][0]["incomplete"], true);
    assert_eq!(b["rows"][1]["cells"][1], "last");
    assert!(idx.blocks.len() <= 3);
    let (_, b) = read(&mut idx, &input, None, 2);
    assert_eq!(b["rows"][0]["line"], 3);
}

#[test]
fn full_file_sort_numeric_and_text_with_filter_and_empty_cells_last() {
    // Place global extremes far past the first 128-row window to prove true full-file sorting.
    let mut csv = String::from("id,score,label\n");
    for i in 1..=300 {
        let score = if i == 250 {
            "-999.5".to_string()
        } else if i == 260 {
            "\"9,999.25\"".to_string()
        } else if i == 270 {
            String::new()
        } else {
            format!("{}", 500 - i)
        };
        let label = if i == 280 {
            "aardvark".to_string()
        } else if i == 290 {
            "Zebra".to_string()
        } else if i % 2 == 0 {
            format!("item_{i:03}_keep")
        } else {
            format!("item_{i:03}_drop")
        };
        csv.push_str(&format!("{i},{score},{label}\n"));
    }
    let raw = csv.into_bytes();

    // 1. Numeric ascending: row 250 (-999.5) must be first, empty row 270 must be last.
    let mut idx = CsvIndex::new(1, "UTF-8", ',', String::new());
    let (m_asc, b_asc) = read_full(
        &mut idx,
        &raw,
        CsvWindowArgs {
            count: 5,
            stats_col: Some(1),
            ..sorted_args(',', 1, CsvSortDirection::Asc)
        },
    );
    assert_eq!(m_asc.sort_status, CsvSortStatus::Applied);
    assert_eq!(b_asc["rows"][0]["cells"][0], "250");
    assert_eq!(b_asc["rows"][0]["cells"][1], "-999.5");
    // No text was ordered, so no collation is reported.
    assert_eq!(m_asc.collation, None);
    // Column stats cover the full file (299 non-empty numeric cells out of 300 data rows).
    assert_eq!(m_asc.stats_status, CsvStatsStatus::Ready);
    let stats = m_asc.col_stats.expect("full-file column stats");
    assert_eq!(stats.col_index, 1);
    assert_eq!(stats.non_empty, 299);
    assert!(stats.is_numeric);
    assert_eq!(stats.min, Some(-999.5));
    assert_eq!(stats.max, Some(9999.25));
    assert_eq!(stats.number_format, CsvNumberFormat::DotDecimal);
    assert_eq!((stats.ambiguous, stats.mixed), (0, false));

    // Check tail of Asc order has empty cell last.
    let (_, b_tail) = read_full(
        &mut idx,
        &raw,
        CsvWindowArgs {
            start: 298,
            count: 5,
            ..sorted_args(',', 1, CsvSortDirection::Asc)
        },
    );
    let tail_rows = b_tail["rows"].as_array().unwrap();
    assert_eq!(tail_rows.last().unwrap()["cells"][0], "270");
    assert_eq!(tail_rows.last().unwrap()["cells"][1], "");

    // 2. Numeric descending: row 260 (9,999.25) first, empty row 270 still last.
    let (m_desc, b_desc) = read_full(
        &mut idx,
        &raw,
        CsvWindowArgs {
            count: 3,
            ..sorted_args(',', 1, CsvSortDirection::Desc)
        },
    );
    assert_eq!(m_desc.sort_status, CsvSortStatus::Applied);
    assert_eq!(b_desc["rows"][0]["cells"][0], "260");
    let (_, b_desc_tail) = read_full(
        &mut idx,
        &raw,
        CsvWindowArgs {
            start: 299,
            count: 2,
            ..sorted_args(',', 1, CsvSortDirection::Desc)
        },
    );
    assert_eq!(b_desc_tail["rows"][0]["cells"][0], "270");

    // 3. Text sort case-insensitivity across whole file ("aardvark" first, "Zebra" last).
    let (m_text, b_text_asc) = read_full(
        &mut idx,
        &raw,
        CsvWindowArgs {
            count: 2,
            ..sorted_args(',', 2, CsvSortDirection::Asc)
        },
    );
    assert_eq!(b_text_asc["rows"][0]["cells"][2], "aardvark");
    assert_eq!(m_text.collation, Some(CollationKind::Fallback));

    let (_, b_text_desc) = read_full(
        &mut idx,
        &raw,
        CsvWindowArgs {
            count: 2,
            ..sorted_args(',', 2, CsvSortDirection::Desc)
        },
    );
    assert_eq!(b_text_desc["rows"][0]["cells"][2], "Zebra");

    // 4. Filter + Sort combined (case-insensitive ASCII filter "KEEP").
    let mut filtered_idx = CsvIndex::new(1, "UTF-8", ',', "KEEP".into());
    let (m_filt, b_filt) = read_full(
        &mut filtered_idx,
        &raw,
        CsvWindowArgs {
            count: 3,
            filter: "KEEP".into(),
            stats_col: Some(1),
            ..sorted_args(',', 1, CsvSortDirection::Asc)
        },
    );
    assert_eq!(m_filt.sort_status, CsvSortStatus::Applied);
    assert_eq!(b_filt["rows"][0]["cells"][0], "250");
    assert_eq!(m_filt.col_stats.unwrap().min, Some(-999.5));
}

#[test]
fn full_file_sort_refuses_honestly_when_budget_exceeded_and_tracks_oversized_records() {
    let mut csv = String::from("k,v\n");
    for i in 0..20 {
        csv.push_str(&format!("{i},val_{i}\n"));
    }
    let raw = csv.into_bytes();
    let mut idx = CsvIndex::new(1, "UTF-8", ',', String::new());
    idx.max_sort_records = 10;
    let (m, b) = read_full(
        &mut idx,
        &raw,
        CsvWindowArgs {
            count: 5,
            ..sorted_args(',', 1, CsvSortDirection::Asc)
        },
    );
    assert_eq!(m.sort_status, CsvSortStatus::BudgetExceeded);
    // The refused sort leaves the window in file order.
    assert_eq!(first_cells(&b), ["k", "0", "1", "2", "3"]);

    // The key bytes are budgeted as well as the row count.
    let mut by_bytes = CsvIndex::new(1, "UTF-8", ',', String::new());
    by_bytes.max_sort_key_bytes = 16;
    let (m, _) = read_full(
        &mut by_bytes,
        &raw,
        sorted_args(',', 1, CsvSortDirection::Asc),
    );
    assert_eq!(m.sort_status, CsvSortStatus::BudgetExceeded);

    // Oversized cell (>32 KiB) and oversized raw record (>64 KiB) increment skipped_oversized_records.
    let mut over = b"a,b\n1,".to_vec();
    over.extend(std::iter::repeat_n(b'x', CELL_BYTES + 200));
    over.extend_from_slice(b"\n2,\"");
    over.extend(std::iter::repeat_n(b'y', CHUNK + 100));
    over.extend_from_slice(b"\"\n3,ok\n");
    let mut over_idx = CsvIndex::new(1, "UTF-8", ',', "ok".into());
    let (m_over, b_over) = read_full(
        &mut over_idx,
        &over,
        CsvWindowArgs {
            count: 10,
            has_header: Some(true),
            ..window_args(',', "ok")
        },
    );
    assert!(m_over.partial);
    assert_eq!(m_over.skipped_oversized_records, 2);
    assert_eq!(b_over["rows"][0]["cells"][1], "ok");
}

#[test]
fn descending_order_reverses_the_groups_and_keeps_file_order_inside_them() {
    let raw = b"id,key\n1,b\n2,a\n3,B\n4,a\n5,\n6,c\n7,A\n";
    let mut idx = CsvIndex::new(1, "UTF-8", ',', String::new());
    let (_, asc) = read_full(&mut idx, raw, sorted_args(',', 1, CsvSortDirection::Asc));
    // Equal keys (case is ignored) stay in file order; the empty cell is last.
    assert_eq!(first_cells(&asc), ["2", "4", "7", "1", "3", "6", "5"]);
    let (_, desc) = read_full(&mut idx, raw, sorted_args(',', 1, CsvSortDirection::Desc));
    assert_eq!(first_cells(&desc), ["6", "1", "3", "2", "4", "7", "5"]);
    // Asking for the ascending order again is unaffected by the descending one.
    let (_, again) = read_full(&mut idx, raw, sorted_args(',', 1, CsvSortDirection::Asc));
    assert_eq!(first_cells(&again), first_cells(&asc));
}

#[test]
fn text_is_ordered_by_the_collator_with_numbers_first() {
    let raw = "id,name\n1,item10\n2,item2\n3,Item1\n4,7\n5,item\n6,\u{e9}t\u{e9}\n".as_bytes();
    let mut idx = CsvIndex::new(1, "UTF-8", ',', String::new());
    let (meta, body) = read_full(
        &mut idx,
        raw,
        CsvWindowArgs {
            collation_locale: Some("en".into()),
            ..sorted_args(',', 1, CsvSortDirection::Asc)
        },
    );
    // The number, then text with digit runs by value: item < Item1 < item2 < item10 < été.
    assert_eq!(first_cells(&body), ["4", "5", "3", "2", "1", "6"]);
    assert_eq!(meta.collation, Some(CollationKind::Fallback));

    // Another locale is another sort, not the cached one.
    let (_, other) = read_full(
        &mut idx,
        raw,
        CsvWindowArgs {
            collation_locale: Some("de".into()),
            ..sorted_args(',', 1, CsvSortDirection::Asc)
        },
    );
    assert_eq!(first_cells(&other), first_cells(&body));
}

#[test]
fn numbers_follow_the_chosen_format_and_auto_does_not_guess() {
    let stats_of = |raw: &[u8], format: Option<CsvNumberFormat>| {
        let mut idx = CsvIndex::new(1, "UTF-8", ';', String::new());
        let (meta, body) = read_full(
            &mut idx,
            raw,
            CsvWindowArgs {
                stats_col: Some(1),
                number_format: format,
                ..sorted_args(';', 1, CsvSortDirection::Asc)
            },
        );
        (meta.col_stats.expect("stats"), first_cells(&body))
    };

    // A decimal comma somewhere decides the whole column.
    let comma = b"id;amount\n1;1.234,56\n2;2,5\n3;10\n4;1.000\n";
    let (stats, order) = stats_of(comma, None);
    assert_eq!(stats.number_format, CsvNumberFormat::CommaDecimal);
    assert!(stats.is_numeric && !stats.mixed);
    assert_eq!((stats.non_empty, stats.ambiguous), (4, 0));
    assert_eq!(stats.sum, 1234.56 + 2.5 + 10.0 + 1000.0);
    assert_eq!((stats.min, stats.max), (Some(2.5), Some(1234.56)));
    assert_eq!(order, ["2", "3", "4", "1"]);

    // Read as written with a decimal point, most of that column is text.
    let (stats, order) = stats_of(comma, Some(CsvNumberFormat::DotDecimal));
    assert_eq!(stats.number_format, CsvNumberFormat::DotDecimal);
    assert!(!stats.is_numeric);
    assert_eq!(stats.sum, 10.0 + 1.0);
    // Numbers first (1.000 is one, 10 is ten), then the two text cells by their characters.
    assert_eq!(order, ["4", "3", "1", "2"]);

    // Nothing decides between 1,234 and 1.234: the cells are left out, and say so.
    let unproven = b"id;amount\n1;1,234\n2;5,678\n3;12\n";
    let (stats, order) = stats_of(unproven, None);
    assert_eq!(stats.number_format, CsvNumberFormat::DotDecimal);
    assert_eq!((stats.non_empty, stats.ambiguous), (3, 2));
    assert!(!stats.is_numeric && !stats.mixed);
    assert_eq!(stats.sum, 12.0);
    assert_eq!(order, ["3", "1", "2"]);
    // The reader's choice settles it either way.
    let (stats, order) = stats_of(unproven, Some(CsvNumberFormat::DotDecimal));
    assert_eq!(
        (stats.sum, stats.ambiguous, stats.is_numeric),
        (6924.0, 0, true)
    );
    assert_eq!(order, ["3", "1", "2"]);
    let (stats, order) = stats_of(unproven, Some(CsvNumberFormat::CommaDecimal));
    assert_eq!((stats.sum, stats.ambiguous), (1.234 + 5.678 + 12.0, 0));
    assert_eq!(order, ["1", "2", "3"]);

    // Both conventions in one column: only cells with one reading count.
    let mixed = b"id;amount\n1;1,234.5\n2;1.234,5\n3;1,234\n4;7\n";
    let (stats, order) = stats_of(mixed, None);
    assert!(stats.mixed && !stats.is_numeric);
    assert_eq!((stats.non_empty, stats.ambiguous), (4, 1));
    assert_eq!(stats.sum, 1234.5 + 1234.5 + 7.0);
    // 7, then the two equal values in file order, then the cell that stayed text.
    assert_eq!(order, ["4", "1", "2", "3"]);
}

#[test]
fn the_rule_of_a_column_comes_from_all_its_rows_whatever_the_filter() {
    // Only the row the filter hides shows that this column uses a decimal point.
    let raw = b"tag;amount\nkeep;1,234\nkeep;5,678\ndrop;0.5\n";
    let mut idx = CsvIndex::new(1, "UTF-8", ';', "keep".into());
    let (meta, body) = read_full(
        &mut idx,
        raw,
        CsvWindowArgs {
            filter: "keep".into(),
            stats_col: Some(1),
            ..sorted_args(';', 1, CsvSortDirection::Desc)
        },
    );
    let stats = meta.col_stats.expect("stats");
    assert_eq!((stats.non_empty, stats.ambiguous), (2, 0));
    assert!(stats.is_numeric);
    assert_eq!(stats.sum, 1234.0 + 5678.0);
    let amounts: Vec<&str> = body["rows"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["cells"][1].as_str().unwrap())
        .collect();
    assert_eq!(amounts, ["5,678", "1,234"]);
    // Numbers only, so no text was ordered.
    assert_eq!(meta.collation, None);
}

fn numbered_table(rows: usize) -> Vec<u8> {
    let mut csv = String::from("id,score,label\n");
    for i in 1..=rows {
        csv.push_str(&format!("{i},{},label{}\n", (i * 7919) % 1000, i % 13));
    }
    csv.into_bytes()
}

#[test]
fn deferred_sort_and_stats_answer_pending_until_their_work_is_finished() {
    let raw = numbered_table(5000);
    let mut idx = CsvIndex::new(1, "UTF-8", ',', String::new());
    let args = CsvWindowArgs {
        count: 3,
        stats_col: Some(1),
        ..sorted_args(',', 1, CsvSortDirection::Asc)
    };
    let (mut meta, mut work) = request_deferred(&mut idx, &raw, &args);
    // While the table is being indexed nothing is started.
    while !meta.complete {
        assert!(work.is_empty());
        assert_eq!(meta.sort_status, CsvSortStatus::Pending);
        assert_eq!(meta.stats_status, CsvStatsStatus::Pending);
        (meta, work) = request_deferred(&mut idx, &raw, &args);
    }
    assert_eq!(work.len(), 2);
    assert_eq!(meta.sort_status, CsvSortStatus::Pending);
    assert_eq!(meta.stats_status, CsvStatsStatus::Pending);
    assert!(meta.col_stats.is_none());
    // The window is served meanwhile, in file order (the header is record 0).
    assert_eq!(first_cells(&body_of(&idx, &meta)), ["id", "1", "2"]);

    // Further requests, at any position, neither wait nor start the work again.
    let scrolled = CsvWindowArgs {
        start: 4000,
        count: 3,
        stats_col: Some(1),
        ..sorted_args(',', 1, CsvSortDirection::Asc)
    };
    let (meta, more) = request_deferred(&mut idx, &raw, &scrolled);
    assert!(more.is_empty());
    assert_eq!(meta.sort_status, CsvSortStatus::Pending);
    assert_eq!(first_cells(&body_of(&idx, &meta)), ["4000", "4001", "4002"]);

    for work in work {
        let finished = run(work, &raw);
        idx.finish(finished);
    }
    let (meta, more) = request_deferred(&mut idx, &raw, &args);
    assert!(more.is_empty());
    assert_eq!(meta.sort_status, CsvSortStatus::Applied);
    assert_eq!(meta.stats_status, CsvStatsStatus::Ready);
    let stats = meta.col_stats.clone().expect("stats");
    assert_eq!(stats.non_empty, 5000);
    assert_eq!((stats.min, stats.max), (Some(0.0), Some(999.0)));
    // 7919 * i is a multiple of 1000 exactly when i is: rows 1000, 2000, ... have score 0.
    assert_eq!(first_cells(&body_of(&idx, &meta)), ["1000", "2000", "3000"]);

    // The other direction needs no new work.
    let (meta, more) = request_deferred(
        &mut idx,
        &raw,
        &CsvWindowArgs {
            count: 1,
            ..sorted_args(',', 1, CsvSortDirection::Desc)
        },
    );
    assert!(more.is_empty());
    assert_eq!(meta.sort_status, CsvSortStatus::Applied);
    let top = body_of(&idx, &meta);
    assert_eq!(top["rows"][0]["cells"][1], "999");
}

#[test]
fn work_for_a_replaced_request_is_cancelled_and_its_result_dropped() {
    let raw = numbered_table(2000);
    let mut idx = CsvIndex::new(1, "UTF-8", ',', String::new());
    let by_score = sorted_args(',', 1, CsvSortDirection::Asc);
    let by_label = sorted_args(',', 2, CsvSortDirection::Asc);
    let (mut meta, mut work) = request_deferred(&mut idx, &raw, &by_score);
    while !meta.complete {
        (meta, work) = request_deferred(&mut idx, &raw, &by_score);
    }
    let score_work = work.pop().expect("sort work");
    let score_cancel = score_work.cancel_token();
    assert!(!score_cancel.is_cancelled());

    // The reader clicks another column before the first sort is done.
    let (meta, mut work) = request_deferred(&mut idx, &raw, &by_label);
    assert_eq!(meta.sort_status, CsvSortStatus::Pending);
    assert!(score_cancel.is_cancelled());
    let label_work = work.pop().expect("sort work");

    // A result of the first sort, even a complete one, must not become the second.
    let collation = CollationService::fallback_only();
    let stale = Work {
        cancel: CancelToken::new(),
        ..score_work
    }
    .run(&collation, &mut |off, len| {
        Ok(raw[off as usize..off as usize + len].to_vec())
    });
    idx.finish(stale);
    let (meta, more) = request_deferred(&mut idx, &raw, &by_label);
    assert_eq!(meta.sort_status, CsvSortStatus::Pending);
    assert!(more.is_empty());

    idx.finish(run(label_work, &raw));
    let (meta, _) = request_deferred(&mut idx, &raw, &by_label);
    assert_eq!(meta.sort_status, CsvSortStatus::Applied);
    assert_eq!(meta.collation, Some(CollationKind::Fallback));

    // Leaving the sorted view stops waiting for it; asking again starts over only if needed.
    let (meta, more) = request_deferred(&mut idx, &raw, &window_args(',', ""));
    assert_eq!(meta.sort_status, CsvSortStatus::None);
    assert!(more.is_empty());
    let (meta, more) = request_deferred(&mut idx, &raw, &by_label);
    assert_eq!(meta.sort_status, CsvSortStatus::Applied);
    assert!(more.is_empty());
}

#[test]
fn work_started_before_the_content_changed_is_cancelled_and_dropped() {
    let mut raw = numbered_table(2000);
    let mut idx = CsvIndex::new(1, "UTF-8", ',', String::new());
    let args = CsvWindowArgs {
        stats_col: Some(1),
        ..sorted_args(',', 1, CsvSortDirection::Asc)
    };
    let (mut meta, mut work) = request_deferred(&mut idx, &raw, &args);
    while !meta.complete {
        (meta, work) = request_deferred(&mut idx, &raw, &args);
    }
    assert_eq!(work.len(), 2);
    let tokens: Vec<CancelToken> = work.iter().map(Work::cancel_token).collect();
    let old_len = raw.len() as u64;
    let old = raw.clone();

    raw.extend_from_slice(b"2001,-5,appended\n");
    idx.appended(2, old_len);
    assert!(tokens.iter().all(CancelToken::is_cancelled));
    // Results computed from the old content, delivered late, are not taken.
    for work in work {
        let fresh = Work {
            cancel: CancelToken::new(),
            ..work
        };
        idx.finish(run(fresh, &old));
    }
    let (mut meta, mut work) = request_deferred(&mut idx, &raw, &args);
    while !meta.complete {
        (meta, work) = request_deferred(&mut idx, &raw, &args);
    }
    assert_eq!(meta.sort_status, CsvSortStatus::Pending);
    assert_eq!(meta.stats_status, CsvStatsStatus::Pending);
    assert_eq!(work.len(), 2);
    for work in work {
        idx.finish(run(work, &raw));
    }
    let (meta, _) = request_deferred(&mut idx, &raw, &args);
    assert_eq!(meta.sort_status, CsvSortStatus::Applied);
    assert_eq!(meta.col_stats.as_ref().expect("stats").min, Some(-5.0));
    assert_eq!(first_cells(&body_of(&idx, &meta))[0], "2001");

    // Dropping the index cancels what it started.
    let (_, mut work) =
        request_deferred(&mut idx, &raw, &sorted_args(',', 2, CsvSortDirection::Asc));
    let token = work.pop().expect("sort work").cancel_token();
    assert!(!token.is_cancelled());
    drop(idx);
    assert!(token.is_cancelled());
}

#[test]
fn failed_work_is_reported_once_and_can_be_started_again() {
    let raw = numbered_table(2000);
    let mut idx = CsvIndex::new(1, "UTF-8", ',', String::new());
    let args = sorted_args(',', 1, CsvSortDirection::Asc);
    let (mut meta, mut work) = request_deferred(&mut idx, &raw, &args);
    while !meta.complete {
        (meta, work) = request_deferred(&mut idx, &raw, &args);
    }
    let failing = work.pop().expect("sort work");
    let finished = failing.run(&CollationService::fallback_only(), &mut |_, _| {
        Err(AppError::internal("read failed"))
    });
    idx.finish(finished);

    let failed = idx.window(
        raw.len() as u64,
        &args,
        &CancelToken::new(),
        Heavy::Deferred,
        |off, len| Ok(raw[off as usize..off as usize + len].to_vec()),
    );
    assert!(failed.is_err());

    let (meta, mut work) = request_deferred(&mut idx, &raw, &args);
    assert_eq!(meta.sort_status, CsvSortStatus::Pending);
    idx.finish(run(work.pop().expect("restarted sort"), &raw));
    let (meta, _) = request_deferred(&mut idx, &raw, &args);
    assert_eq!(meta.sort_status, CsvSortStatus::Applied);
}

#[test]
fn cancelled_work_stops_between_blocks() {
    let raw = numbered_table(20_000);
    let mut idx = CsvIndex::new(1, "UTF-8", ',', String::new());
    let args = CsvWindowArgs {
        stats_col: Some(2),
        ..sorted_args(',', 2, CsvSortDirection::Asc)
    };
    let (mut meta, mut work) = request_deferred(&mut idx, &raw, &args);
    while !meta.complete {
        (meta, work) = request_deferred(&mut idx, &raw, &args);
    }
    assert!(idx.blocks.len() > 4, "the table must span several blocks");
    for work in work {
        let cancel = work.cancel_token();
        let mut reads = 0usize;
        let finished = work.run(&CollationService::fallback_only(), &mut |off, len| {
            reads += 1;
            if reads == 2 {
                cancel.cancel();
            }
            Ok(raw[off as usize..off as usize + len].to_vec())
        });
        assert_eq!(reads, 2, "no block is read after the cancellation");
        // The index no longer waits for cancelled work, so nothing is recorded.
        drop(finished);
    }
}
