//! Locale-aware ordering of short texts such as file names and table cells.
//!
//! The headless crates carry no collation data. A shell that can order text by the rules of a
//! language (the operating system's collation) exposes it through
//! [`PlatformHost::text_collator`](crate::PlatformHost::text_collator); without one the built-in
//! [`FallbackCollator`] is used and every result says so through [`CollationKind`].

use crate::host::PlatformHost;
use serde::{Deserialize, Serialize};
use std::sync::{Arc, Mutex};

/// Orders texts the way a reader of one language expects: letters by that language's rules,
/// letter case and character width ignored, and a run of digits by its numeric value
/// (`item2` before `item10`).
pub trait TextCollator: Send + Sync {
    /// Appends to `out` a key whose byte-wise order is the collation order of `text`.
    ///
    /// Two texts the collator does not tell apart get equal keys; callers break such ties
    /// themselves. Returns false, with `out` unchanged, when no key can be produced.
    fn sort_key(&self, text: &str, out: &mut Vec<u8>) -> bool;
}

/// Which implementation produced an order, so a user interface can say when the order is not
/// that of a language.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum CollationKind {
    /// The collation of the platform, for the requested locale.
    Platform,
    /// The built-in order: not that of any language.
    Fallback,
}

/// A collator together with what it is.
#[derive(Clone)]
pub struct ResolvedCollator {
    pub collator: Arc<dyn TextCollator>,
    pub kind: CollationKind,
}

/// Built-in order used when the platform provides none: characters compare by code point after
/// lowercasing, and a run of ASCII digits compares by numeric value and sorts before any other
/// character. It ignores the rules of every language.
#[derive(Debug, Default, Clone, Copy)]
pub struct FallbackCollator;

/// Starts a digit run in a fallback key. Lower than every byte a character can produce there.
const DIGIT_RUN: u8 = 0x01;

impl TextCollator for FallbackCollator {
    fn sort_key(&self, text: &str, out: &mut Vec<u8>) -> bool {
        let mut chars = text.chars().peekable();
        while let Some(ch) = chars.next() {
            if ch.is_ascii_digit() {
                let mut digits = String::new();
                digits.push(ch);
                while let Some(next) = chars.peek().copied().filter(char::is_ascii_digit) {
                    digits.push(next);
                    chars.next();
                }
                // More significant digits means a larger number, so the length goes first.
                let significant = digits.trim_start_matches('0');
                let significant = if significant.is_empty() {
                    "0"
                } else {
                    significant
                };
                let len = significant.len().min(usize::from(u16::MAX)) as u16;
                out.push(DIGIT_RUN);
                out.extend_from_slice(&len.to_be_bytes());
                out.extend_from_slice(&significant.as_bytes()[..usize::from(len)]);
                continue;
            }
            for lower in ch.to_lowercase() {
                let mut buf = [0u8; 4];
                for &byte in lower.encode_utf8(&mut buf).as_bytes() {
                    // Keep the two lowest byte values free for the digit-run marker.
                    out.push(byte.max(DIGIT_RUN + 1));
                }
            }
        }
        true
    }
}

/// Hands out collators by locale: the platform's when the shell provides one for that locale,
/// otherwise the fallback. Collators are created once per locale.
pub struct CollationService {
    host: Option<Arc<dyn PlatformHost>>,
    resolved: Mutex<Vec<(String, ResolvedCollator)>>,
}

impl CollationService {
    pub fn new(host: Option<Arc<dyn PlatformHost>>) -> Self {
        Self {
            host,
            resolved: Mutex::new(Vec::new()),
        }
    }

    /// A service that always answers with the fallback.
    pub fn fallback_only() -> Self {
        Self::new(None)
    }

    /// The collator for `locale`, a BCP 47 language tag such as `zh-CN`.
    pub fn collator(&self, locale: &str) -> ResolvedCollator {
        let mut resolved = self.resolved.lock().unwrap_or_else(|p| p.into_inner());
        if let Some((_, found)) = resolved.iter().find(|(known, _)| known == locale) {
            return found.clone();
        }
        let found = match self.host.as_ref().and_then(|h| h.text_collator(locale)) {
            Some(collator) => ResolvedCollator {
                collator,
                kind: CollationKind::Platform,
            },
            None => ResolvedCollator {
                collator: Arc::new(FallbackCollator),
                kind: CollationKind::Fallback,
            },
        };
        // A caller cycling through made-up locales must not grow this without bound.
        if resolved.len() >= 16 {
            resolved.remove(0);
        }
        resolved.push((locale.to_string(), found.clone()));
        found
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(text: &str) -> Vec<u8> {
        let mut out = Vec::new();
        assert!(FallbackCollator.sort_key(text, &mut out));
        out
    }

    #[test]
    fn fallback_orders_digit_runs_by_value_and_ignores_case() {
        let mut names = vec![
            "item10", "Item2", "item1", "item02", "ITEM", "item", "item2b",
        ];
        names.sort_by_key(|name| key(name));
        // `sort_by_key` is stable, so texts with equal keys keep their input order.
        assert_eq!(
            names,
            ["ITEM", "item", "item1", "Item2", "item02", "item2b", "item10"]
        );
        assert_eq!(key("item2"), key("ITEM002"));
        assert_eq!(key("0"), key("000"));
    }

    #[test]
    fn fallback_puts_digits_before_letters_and_shorter_prefixes_first() {
        assert!(key("a1") < key("ab"));
        assert!(key("a") < key("a1"));
        assert!(key("9") < key("a"));
        assert!(key("") < key("0"));
        assert!(key("99999999999999999999999") < key("100000000000000000000000"));
    }

    #[test]
    fn service_answers_with_the_fallback_when_no_host_provides_a_collator() {
        let service = CollationService::fallback_only();
        let first = service.collator("zh-CN");
        assert_eq!(first.kind, CollationKind::Fallback);
        let again = service.collator("zh-CN");
        assert!(Arc::ptr_eq(&first.collator, &again.collator));
    }
}
