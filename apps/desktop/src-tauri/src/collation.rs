//! Text collation of the operating system, offered to the engine through `PlatformHost`.

use omniview_core::TextCollator;
use std::sync::Arc;

/// The operating system's collator for `locale` (a BCP 47 tag), or `None` when there is none.
pub(crate) fn platform_collator(locale: &str) -> Option<Arc<dyn TextCollator>> {
    #[cfg(target_os = "windows")]
    {
        win::NlsCollator::new(locale).map(|c| Arc::new(c) as Arc<dyn TextCollator>)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = locale;
        None
    }
}

#[cfg(target_os = "windows")]
mod win {
    use omniview_core::TextCollator;
    use std::ffi::c_void;
    use std::ptr;

    const LCMAP_SORTKEY: u32 = 0x0000_0400;
    const SORT_DIGITSASNUMBERS: u32 = 0x0000_0008;
    const SORT_STRINGSORT: u32 = 0x0000_1000;
    const LINGUISTIC_IGNORECASE: u32 = 0x0000_0010;
    const NORM_IGNOREKANATYPE: u32 = 0x0001_0000;
    const NORM_IGNOREWIDTH: u32 = 0x0002_0000;
    /// Case, kana type and character width do not distinguish texts; accents do. Hyphens and
    /// apostrophes are ordered as the symbols they are: the default "word sort" would skip them,
    /// which suits prose and scatters names such as `img-2` among `img2`.
    const FLAGS: u32 = LCMAP_SORTKEY
        | SORT_DIGITSASNUMBERS
        | SORT_STRINGSORT
        | LINGUISTIC_IGNORECASE
        | NORM_IGNOREKANATYPE
        | NORM_IGNOREWIDTH;
    /// Ends each of the weight levels of a sort key. No weight has this value or a lower one.
    const LEVEL_END: u8 = 0x01;

    #[link(name = "kernel32")]
    extern "system" {
        /// With `LCMAP_SORTKEY` the destination receives bytes and `cch_dest` counts bytes.
        fn LCMapStringEx(
            lp_locale_name: *const u16,
            dw_map_flags: u32,
            lp_src_str: *const u16,
            cch_src: i32,
            lp_dest_str: *mut u8,
            cch_dest: i32,
            lp_version_information: *mut c_void,
            lp_reserved: *mut c_void,
            sort_handle: isize,
        ) -> i32;
    }

    /// Windows NLS collation for one locale.
    pub(super) struct NlsCollator {
        /// Locale name as a NUL-terminated UTF-16 string.
        locale: Vec<u16>,
    }

    impl NlsCollator {
        pub(super) fn new(locale: &str) -> Option<Self> {
            let well_formed = !locale.is_empty()
                && locale.len() <= 84
                && locale
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-');
            if !well_formed {
                return None;
            }
            let collator = Self {
                locale: locale.encode_utf16().chain(Some(0)).collect(),
            };
            // A locale the system rejects fails on every text; find that out once, here.
            let mut probe = Vec::new();
            (collator.sort_key("a", &mut probe) && !probe.is_empty()).then_some(collator)
        }

        /// Writes the sort key of `src` into `dest` and returns its length including the
        /// terminating zero byte, or the length needed when `dest` is empty. Zero on failure.
        fn map(&self, src: &[u16], dest: &mut [u8]) -> usize {
            let (Ok(src_len), Ok(dest_len)) = (i32::try_from(src.len()), i32::try_from(dest.len()))
            else {
                return 0;
            };
            // SAFETY: `locale` is NUL-terminated and outlives the call; `src` and `dest` are
            // valid for the lengths passed; an empty `dest` is passed as a null pointer with
            // length zero, which asks for the required size; the remaining arguments are the
            // documented null or zero values.
            let written = unsafe {
                LCMapStringEx(
                    self.locale.as_ptr(),
                    FLAGS,
                    src.as_ptr(),
                    src_len,
                    if dest.is_empty() {
                        ptr::null_mut()
                    } else {
                        dest.as_mut_ptr()
                    },
                    dest_len,
                    ptr::null_mut(),
                    ptr::null_mut(),
                    0,
                )
            };
            usize::try_from(written).unwrap_or(0)
        }

        /// Appends the sort key exactly as the system returns it, without its terminating zero.
        fn raw_key(&self, text: &str, out: &mut Vec<u8>) -> bool {
            let mut short = [0u16; 160];
            let mut long = Vec::new();
            // A UTF-16 encoding never has more units than the UTF-8 one has bytes.
            let src: &[u16] = if text.len() <= short.len() {
                let mut len = 0;
                for unit in text.encode_utf16() {
                    short[len] = unit;
                    len += 1;
                }
                &short[..len]
            } else {
                long.extend(text.encode_utf16());
                &long
            };

            // Most keys fit a small buffer, which saves asking for the size first.
            let mut small = [0u8; 512];
            let written = self.map(src, &mut small);
            if written > 0 && written <= small.len() {
                out.extend_from_slice(&small[..written - 1]);
                return true;
            }
            let needed = self.map(src, &mut []);
            if needed == 0 {
                return false;
            }
            let start = out.len();
            out.resize(start + needed, 0);
            let written = self.map(src, &mut out[start..]);
            if written == 0 || written > needed {
                out.truncate(start);
                return false;
            }
            out.truncate(start + written - 1);
            true
        }
    }

    impl TextCollator for NlsCollator {
        fn sort_key(&self, text: &str, out: &mut Vec<u8>) -> bool {
            if text.is_empty() {
                // The system rejects an empty source; the empty key sorts first, as it should.
                return true;
            }
            let start = out.len();
            if !self.raw_key(text, out) {
                return false;
            }
            // A key is its weight levels, each followed by `LEVEL_END`; for most texts all
            // levels after the first are empty. Dropping the run of `LEVEL_END` at the end
            // keeps the byte order of the keys, because nothing sorts below `LEVEL_END`, and
            // keeps different keys different, because every key has the same number of levels.
            while out.len() > start && out.last() == Some(&LEVEL_END) {
                out.pop();
            }
            true
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn shortened_keys_order_texts_exactly_as_the_keys_of_the_system_do() {
            let texts = [
                "",
                "a",
                "A",
                "ab",
                "a-b",
                "a b",
                "a_b",
                "abc",
                "abd",
                "Apfel",
                "\u{c4}pfel",
                "apfel2",
                "apfel10",
                "resume",
                "r\u{e9}sum\u{e9}",
                "it's",
                "its",
                "co-op",
                "coop",
                "\u{30ab}\u{30bf}\u{30ab}\u{30ca}",
                "\u{304b}\u{305f}\u{304b}\u{306a}",
                "\u{963f}",
                "\u{6ce2}",
                "\u{4e2d}",
                "\u{4e2d}\u{6587}",
                "007",
                "7",
                "z",
                "\u{ff41}\u{ff42}",
                "!",
                "~",
            ];
            for locale in ["en", "de", "ja", "zh-CN", "sv"] {
                let collator = NlsCollator::new(locale).expect("system collator");
                let keys: Vec<(Vec<u8>, Vec<u8>)> = texts
                    .iter()
                    .map(|text| {
                        let (mut raw, mut short) = (Vec::new(), Vec::new());
                        if !text.is_empty() {
                            assert!(collator.raw_key(text, &mut raw));
                            // The premise of the shortening: four levels end in every key.
                            let level_ends = raw.iter().filter(|b| **b == LEVEL_END).count();
                            assert_eq!(level_ends, 4, "{locale} {text:?}");
                            assert!(raw.iter().all(|b| *b >= LEVEL_END), "{locale} {text:?}");
                        }
                        assert!(collator.sort_key(text, &mut short));
                        (raw, short)
                    })
                    .collect();
                for (i, a) in keys.iter().enumerate() {
                    for (j, b) in keys.iter().enumerate() {
                        assert_eq!(
                            a.0.cmp(&b.0),
                            a.1.cmp(&b.1),
                            "{locale}: {:?} against {:?}",
                            texts[i],
                            texts[j]
                        );
                    }
                }
            }
        }
    }
}

#[cfg(all(test, target_os = "windows"))]
mod tests {
    use super::platform_collator;

    fn key(locale: &str, text: &str) -> Vec<u8> {
        let collator = platform_collator(locale).expect("system collator");
        let mut out = Vec::new();
        assert!(collator.sort_key(text, &mut out));
        out
    }

    fn sorted<'a>(locale: &str, mut texts: Vec<&'a str>) -> Vec<&'a str> {
        texts.sort_by_key(|text| key(locale, text));
        texts
    }

    #[test]
    fn digit_runs_compare_by_value_and_case_and_width_are_ignored() {
        assert_eq!(
            sorted("en", vec!["item10", "item2", "Item1", "item20", "item3"]),
            ["Item1", "item2", "item3", "item10", "item20"]
        );
        assert_eq!(key("en", "report"), key("en", "REPORT"));
        assert_eq!(key("en", "abc"), key("en", "\u{ff41}\u{ff42}\u{ff43}"));
        // Byte order would put every capital before every small letter.
        assert_eq!(sorted("en", vec!["b", "C", "a", "D"]), ["a", "b", "C", "D"]);
    }

    #[test]
    fn hyphens_are_symbols_that_sort_before_digits_and_letters() {
        assert_eq!(
            sorted("en", vec!["img2", "img-2", "img1", "img-1", "imga"]),
            ["img-1", "img-2", "img1", "img2", "imga"]
        );
        assert_ne!(key("en", "co-op"), key("en", "coop"));
    }

    #[test]
    fn chinese_follows_pinyin_in_zh_cn_rather_than_code_points() {
        // By code point the order is 中 (U+4E2D), 波 (U+6CE2), 阿 (U+963F).
        assert_eq!(
            sorted("zh-CN", vec!["\u{4e2d}", "\u{963f}", "\u{6ce2}"]),
            ["\u{963f}", "\u{6ce2}", "\u{4e2d}"]
        );
    }

    #[test]
    fn accented_letters_sort_next_to_their_base_letter() {
        // By code point "Äpfel" would come after "Zebra".
        assert_eq!(
            sorted("de", vec!["Zebra", "\u{c4}pfel", "Banane", "Apfel"]),
            ["Apfel", "\u{c4}pfel", "Banane", "Zebra"]
        );
        assert_ne!(key("de", "Apfel"), key("de", "\u{c4}pfel"));
    }

    #[test]
    fn keys_are_appended_and_long_or_empty_texts_are_handled() {
        let collator = platform_collator("en").expect("system collator");
        let mut out = vec![7u8];
        assert!(collator.sort_key("", &mut out));
        assert_eq!(out, [7]);
        assert!(collator.sort_key("a", &mut out));
        assert_eq!(out[0], 7);
        assert_eq!(out[1..], key("en", "a")[..]);

        // Longer than both the UTF-16 and the key stack buffers.
        let long_a = format!("{}a", "x".repeat(2000));
        let long_b = format!("{}b", "x".repeat(2000));
        assert!(key("en", &long_a) < key("en", &long_b));
        assert!(!key("en", &long_a).contains(&0));
    }

    #[test]
    fn malformed_or_unknown_locale_names_yield_no_collator() {
        assert!(platform_collator("").is_none());
        assert!(platform_collator("en_US.UTF-8").is_none());
        assert!(platform_collator("xx-not-a-locale-zz").is_none());
    }
}
