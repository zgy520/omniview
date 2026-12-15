use super::*;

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
        source_line: None,
        count: 1,
        delimiter: ',',
        filter: String::new(),
        sort_col: None,
        sort_dir: None,
        has_header: None,
        stats_col: None,
    };
    let m = idx
        .window(data.len() as u64, &a, &CancelToken::new(), |off, n| {
            Ok(data[off as usize..off as usize + n].to_vec())
        })
        .unwrap();
    assert!(m.complete && !m.partial);
    assert_eq!(m.total_records, 601);
    let b: serde_json::Value = serde_json::from_slice(&idx.asset(2, &m.asset_id).unwrap()).unwrap();
    assert_eq!(b["rows"][0]["cells"][1], "one\ntwo");
}

#[test]
fn cancellation_between_chunks_can_resume_without_duplicates() {
    let input = b"1,x\n".repeat(CHUNK * 2);
    let mut idx = CsvIndex::new(1, "UTF-8", ',', String::new());
    let initial = read(&mut idx, &input, None, 0).0;
    let token = CancelToken::new();
    let args = CsvWindowArgs {
        start: 0,
        source_line: None,
        count: 5,
        delimiter: ',',
        filter: String::new(),
        sort_col: None,
        sort_dir: None,
        has_header: None,
        stats_col: None,
    };
    assert!(idx
        .window(input.len() as u64, &args, &token, |off, n| {
            token.cancel();
            Ok(input[off as usize..off as usize + n].to_vec())
        })
        .is_err());
    assert!(idx.asset(1, &initial.asset_id).is_some());
    let (m, b) = read(&mut idx, &input, None, 3);
    assert!(m.complete);
    assert_eq!(m.total_records, (CHUNK * 2) as u64);
    assert_eq!(b["rows"][0]["record"], 3);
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
        count: 128,
        delimiter: index.syntax.delim,
        filter: index.syntax.needle.clone(),
        sort_col: None,
        sort_dir: None,
        has_header: None,
        stats_col: None,
    };
    let meta = index
        .window(
            input.len() as u64,
            &args,
            &CancelToken::new(),
            |off, len| Ok(input[off as usize..off as usize + len].to_vec()),
        )
        .unwrap();
    let bytes = index.asset(1, &meta.asset_id).unwrap();
    assert!(bytes.len() <= ASSET_LIMIT);
    (meta, serde_json::from_slice(&bytes).unwrap())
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

fn read_full(
    index: &mut CsvIndex,
    input: &[u8],
    args: CsvWindowArgs,
) -> (CsvWindowMeta, serde_json::Value) {
    let mut meta = index
        .window(
            input.len() as u64,
            &args,
            &CancelToken::new(),
            |off, len| Ok(input[off as usize..off as usize + len].to_vec()),
        )
        .unwrap();
    while !meta.complete {
        meta = index
            .window(
                input.len() as u64,
                &args,
                &CancelToken::new(),
                |off, len| Ok(input[off as usize..off as usize + len].to_vec()),
            )
            .unwrap();
    }
    let bytes = index.asset(1, &meta.asset_id).unwrap();
    (meta, serde_json::from_slice(&bytes).unwrap())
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
            start: 0,
            source_line: None,
            count: 5,
            delimiter: ',',
            filter: String::new(),
            sort_col: Some(1),
            sort_dir: Some(CsvSortDirection::Asc),
            has_header: Some(true),
            stats_col: Some(1),
        },
    );
    assert_eq!(m_asc.sort_status, CsvSortStatus::Applied);
    assert_eq!(b_asc["rows"][0]["cells"][0], "250");
    assert_eq!(b_asc["rows"][0]["cells"][1], "-999.5");
    // Column stats cover the full file (299 non-empty numeric cells out of 300 data rows).
    let stats = m_asc.col_stats.expect("full-file column stats");
    assert_eq!(stats.col_index, 1);
    assert_eq!(stats.non_empty, 299);
    assert!(stats.is_numeric);
    assert_eq!(stats.min, Some(-999.5));
    assert_eq!(stats.max, Some(9999.25));

    // Check tail of Asc order has empty cell last.
    let (_, b_tail) = read_full(
        &mut idx,
        &raw,
        CsvWindowArgs {
            start: 298,
            source_line: None,
            count: 5,
            delimiter: ',',
            filter: String::new(),
            sort_col: Some(1),
            sort_dir: Some(CsvSortDirection::Asc),
            has_header: Some(true),
            stats_col: None,
        },
    );
    let tail_rows = b_tail["rows"].as_array().unwrap();
    assert_eq!(tail_rows.last().unwrap()["cells"][0], "270");
    assert_eq!(tail_rows.last().unwrap()["cells"][1], "");

    // 2. Numeric descending (instant cache flip): row 260 (9,999.25) first, empty row 270 still last!
    let (m_desc, b_desc) = read_full(
        &mut idx,
        &raw,
        CsvWindowArgs {
            start: 0,
            source_line: None,
            count: 3,
            delimiter: ',',
            filter: String::new(),
            sort_col: Some(1),
            sort_dir: Some(CsvSortDirection::Desc),
            has_header: Some(true),
            stats_col: None,
        },
    );
    assert_eq!(m_desc.sort_status, CsvSortStatus::Applied);
    assert_eq!(b_desc["rows"][0]["cells"][0], "260");
    let (_, b_desc_tail) = read_full(
        &mut idx,
        &raw,
        CsvWindowArgs {
            start: 299,
            source_line: None,
            count: 2,
            delimiter: ',',
            filter: String::new(),
            sort_col: Some(1),
            sort_dir: Some(CsvSortDirection::Desc),
            has_header: Some(true),
            stats_col: None,
        },
    );
    assert_eq!(b_desc_tail["rows"][0]["cells"][0], "270");

    // 3. Text sort case-insensitivity across whole file ("aardvark" first, "Zebra" last).
    let (_, b_text_asc) = read_full(
        &mut idx,
        &raw,
        CsvWindowArgs {
            start: 0,
            source_line: None,
            count: 2,
            delimiter: ',',
            filter: String::new(),
            sort_col: Some(2),
            sort_dir: Some(CsvSortDirection::Asc),
            has_header: Some(true),
            stats_col: None,
        },
    );
    assert_eq!(b_text_asc["rows"][0]["cells"][2], "aardvark");

    let (_, b_text_desc) = read_full(
        &mut idx,
        &raw,
        CsvWindowArgs {
            start: 0,
            source_line: None,
            count: 2,
            delimiter: ',',
            filter: String::new(),
            sort_col: Some(2),
            sort_dir: Some(CsvSortDirection::Desc),
            has_header: Some(true),
            stats_col: None,
        },
    );
    assert_eq!(b_text_desc["rows"][0]["cells"][2], "Zebra");

    // 4. Filter + Sort combined (case-insensitive ASCII filter "KEEP").
    let mut filtered_idx = CsvIndex::new(1, "UTF-8", ',', "KEEP".into());
    let (m_filt, b_filt) = read_full(
        &mut filtered_idx,
        &raw,
        CsvWindowArgs {
            start: 0,
            source_line: None,
            count: 3,
            delimiter: ',',
            filter: "KEEP".into(),
            sort_col: Some(1),
            sort_dir: Some(CsvSortDirection::Asc),
            has_header: Some(true),
            stats_col: Some(1),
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
    let (m, _) = read_full(
        &mut idx,
        &raw,
        CsvWindowArgs {
            start: 0,
            source_line: None,
            count: 5,
            delimiter: ',',
            filter: String::new(),
            sort_col: Some(1),
            sort_dir: Some(CsvSortDirection::Asc),
            has_header: Some(true),
            stats_col: None,
        },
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
            start: 0,
            source_line: None,
            count: 10,
            delimiter: ',',
            filter: "ok".into(),
            sort_col: None,
            sort_dir: None,
            has_header: Some(true),
            stats_col: None,
        },
    );
    assert!(m_over.partial);
    assert_eq!(m_over.skipped_oversized_records, 2);
    assert_eq!(b_over["rows"][0]["cells"][1], "ok");
}
