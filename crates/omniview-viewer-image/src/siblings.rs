//! The images of one directory, in the order a reader steps through them.
//!
//! A directory can hold far more images than one answer may carry, so the whole order is kept
//! here and callers are handed windows of it. One directory is kept at a time: the one asked
//! about last.

use crate::provider::is_supported_image_name;
use crate::session::ImageSiblingItem;
use omniview_core::{
    AppError, CancelToken, CollationKind, CollationService, DirChild, FallbackCollator,
    ResourceKind, ResourceUri, TextCollator, VfsAccessor,
};
use serde::{Deserialize, Serialize};
use std::cmp::Reverse;
use std::ops::Range;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// Children of a directory examined by one scan. A directory with more is listed in part,
/// and says so.
const MAX_SCANNED_CHILDREN: usize = 200_000;
/// Bytes of image names kept from one scan. Images past that are left out, and the listing
/// says so.
const MAX_NAME_BYTES: usize = 16 * 1024 * 1024;
/// Items a window request gets on each side of its centre, at most.
pub const MAX_WINDOW_RADIUS: u32 = 200;
/// Items in the answer of the older `image.list_siblings`, at most.
const LIST_SIBLINGS_COUNT: u64 = 2000;
/// Orders (sort and language) kept for the directory.
const MAX_ORDERS: usize = 4;
/// Stored for an image whose size is not known.
const NO_SIZE: u64 = u64::MAX;
/// Stored for an image whose modification time is not known.
const NO_TIME: i64 = i64::MIN;

/// How long a listing is used before the directory is scanned again, and how long work on it
/// goes on for a request that is cancelled.
///
/// The time stamp of the directory is compared on every request, and a listing whose stamp
/// has moved is never used. But not every change moves it: a file rewritten in place does
/// not, some file systems never move it, and it counts in whole seconds. So a listing is
/// also given up on after a while. A scan that finds what the listing has keeps the listing,
/// with its orders and the windows callers hold of them.
#[derive(Clone, Copy)]
struct Trust {
    /// A listing is used this long at least.
    least: Duration,
    /// And this many times as long as its scan took, so that scanning again takes a small
    /// part of the time however large or slow the directory.
    per_scan_time: u32,
    /// Work for a cancelled request is given up only once the request has taken this long.
    ///
    /// Stepping through a directory closes one image document and opens the next many times
    /// a second, and closing a document cancels what it asked for. The next image asks about
    /// the same directory at once: what a short scan or sort made serves it, where giving
    /// the work up would only begin it again, for as long as the stepping goes on.
    finish_within: Duration,
}

impl Default for Trust {
    fn default() -> Self {
        Self {
            least: Duration::from_secs(5),
            per_scan_time: 20,
            finish_within: Duration::from_millis(250),
        }
    }
}

impl Trust {
    /// For how long a listing is used after a scan that took `scan_time`.
    fn after(self, scan_time: Duration) -> Duration {
        self.least.max(scan_time.saturating_mul(self.per_scan_time))
    }
}

/// Tells when work for a request is to be given up: the request is cancelled, and has taken
/// longer than short work is allowed to take.
struct GiveUp<'a> {
    cancel: &'a CancelToken,
    started: Instant,
    after: Duration,
}

impl GiveUp<'_> {
    fn now(&self) -> bool {
        self.cancel.is_cancelled() && self.started.elapsed() >= self.after
    }
}

/// How the images of a directory are ordered. Images that tie are ordered by name.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum ImageSiblingSort {
    /// By name, in the order of a language.
    #[default]
    Name,
    /// Most recently modified first.
    MtimeDesc,
    /// Largest first.
    SizeDesc,
}

/// Identifies a window: which order it was cut from, and where.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct ImageSiblingWindowKey {
    pub version: u64,
    pub start: u64,
    pub count: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct ImageSiblingWindowArgs {
    /// By name when absent.
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub sort: ImageSiblingSort,
    /// BCP 47 tag of the language whose order sorts names, normally the interface language.
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional))]
    pub locale: Option<String>,
    /// Position in the order to centre the window on. When absent the window follows the
    /// open image: it is centred on it, unless the caller holds a window of the same order
    /// that still has the image at least a quarter of `radius` away from each of its edges,
    /// an edge at an end of the order aside. That window is kept.
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional))]
    pub center: Option<u64>,
    /// Items wanted on each side of the centre; at most 200 are given.
    pub radius: u32,
    /// The window the caller holds. When it is the answer, the answer says `unchanged` and
    /// carries no items.
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional))]
    pub held: Option<ImageSiblingWindowKey>,
    /// Scan the directory again whether or not it seems to have changed. For a caller that
    /// found a listed image gone.
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub refresh: bool,
}

impl ImageSiblingWindowArgs {
    pub const ACTION: &'static str = "image.sibling_window";
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct ImageSiblingWindow {
    /// Names the order the window was cut from. Another sort, another language and a
    /// directory that has changed each give another version.
    pub version: u64,
    /// Position of the first item of the window in the whole order.
    pub start: u64,
    /// How many positions the window covers.
    pub count: u64,
    /// How many images the order has.
    pub total: u64,
    /// Position of the open image, or null when it is not an image by its name.
    pub current: Option<u64>,
    /// The window the caller holds is the answer; `items` is empty.
    pub unchanged: bool,
    /// The images at `start`, `start + 1`, ... unless `unchanged`.
    pub items: Vec<ImageSiblingItem>,
    /// The directory has more entries than one scan examines, so images may be missing.
    pub scan_truncated: bool,
    /// What ordered the names.
    pub collation: CollationKind,
}

/// Names stored end to end.
#[derive(Default)]
struct Names {
    text: String,
    /// Where each name ends in `text`.
    ends: Vec<u32>,
}

impl Names {
    fn len(&self) -> usize {
        self.ends.len()
    }

    fn push(&mut self, name: &str) {
        self.text.push_str(name);
        self.ends.push(self.text.len() as u32);
    }

    fn get(&self, entry: u32) -> &str {
        let entry = entry as usize;
        let start = match entry {
            0 => 0,
            _ => self.ends[entry - 1] as usize,
        };
        &self.text[start..self.ends[entry] as usize]
    }
}

/// The images found in a directory, in the order they were found.
#[derive(Default)]
struct Found {
    names: Names,
    sizes: Vec<u64>,
    modified: Vec<i64>,
    /// Entries that are links, ascending.
    links: Vec<u32>,
    /// Images may be missing: the directory has more than one scan examines.
    truncated: bool,
}

impl Found {
    fn push(&mut self, name: &str, size: Option<u64>, modified: Option<i64>, is_link: bool) {
        if is_link {
            self.links.push(self.names.len() as u32);
        }
        self.names.push(name);
        self.sizes.push(size.unwrap_or(NO_SIZE));
        self.modified.push(modified.unwrap_or(NO_TIME));
    }
}

fn cancelled() -> AppError {
    AppError::internal("image sibling listing cancelled")
}

/// Goes through `dir` once and keeps its images.
fn scan(vfs: &dyn VfsAccessor, dir: &ResourceUri, give_up: &GiveUp<'_>) -> Result<Found, AppError> {
    // The source stops the scan when this is cancelled, which is not when the request is.
    let stop = CancelToken::new();
    let mut found = Found::default();
    let mut too_many_names = false;
    let mut keep_images = |child: DirChild<'_>| {
        if give_up.now() {
            stop.cancel();
        }
        if child.kind != ResourceKind::File || !is_supported_image_name(child.name) {
            return;
        }
        if found.names.text.len() + child.name.len() > MAX_NAME_BYTES {
            too_many_names = true;
            return;
        }
        found.push(
            child.name,
            child.size_bytes,
            child.modified_at,
            child.is_link,
        );
    };
    let outcome = vfs.scan_dir(dir, MAX_SCANNED_CHILDREN, &stop, &mut keep_images)?;
    found.truncated = outcome.truncated || too_many_names;
    Ok(found)
}

/// One order of the images of a directory.
struct Order {
    /// Told to callers with every window cut from this order, so that a window they hold is
    /// known again. No two orders ever made share one.
    version: u64,
    /// Entries in order.
    entries: Vec<u32>,
    collation: CollationKind,
}

impl Order {
    fn position_of(&self, entry: u32) -> Option<u64> {
        self.entries
            .iter()
            .position(|&other| other == entry)
            .map(|position| position as u64)
    }
}

/// The items of a window, or the entries the directory could not name.
enum Named {
    All(Vec<ImageSiblingItem>),
    AllBut(Vec<u32>),
}

/// Which positions of an order a request is given.
#[derive(Clone, Copy)]
enum Span {
    /// So many on each side of a position, or of the open image.
    Around { center: Option<u64>, radius: u64 },
    /// So many in all, the open image in their middle where the order has enough on both
    /// sides of it, as `image.list_siblings` always gave them.
    Block { count: u64 },
}

impl Span {
    /// The positions given of an order of `total` images in which the open image is at
    /// `current`. `held` is the window of that order the caller has, if it has one.
    fn of(self, total: u64, current: Option<u64>, held: Option<Range<u64>>) -> Range<u64> {
        match self {
            Span::Around { center, radius } => {
                // A window that follows the open image stays where it is while the image
                // is well inside it: stepping through a directory then asks for a new
                // window once in a long while, not with every step.
                if let (None, Some(current), Some(held)) = (center, current, held) {
                    let margin = radius / 4;
                    let before = held.start == 0 || current >= held.start.saturating_add(margin);
                    let after = held.end == total || current.saturating_add(margin) < held.end;
                    if held.contains(&current) && before && after {
                        return held;
                    }
                }
                let center = center.or(current).unwrap_or(0).min(total.saturating_sub(1));
                let end = center.saturating_add(radius).saturating_add(1).min(total);
                center.saturating_sub(radius)..end
            }
            Span::Block { count } => {
                let start = current
                    .unwrap_or(0)
                    .saturating_sub(count / 2)
                    .min(total.saturating_sub(count));
                start..start.saturating_add(count).min(total)
            }
        }
    }
}

/// The images of one directory.
struct Listing {
    dir: ResourceUri,
    /// Modification time of the directory when it was scanned.
    stamp: Option<i64>,
    scanned_at: Instant,
    scan_time: Duration,
    /// Not scanned again before this: a scan of it was given up with its request.
    left_alone_until: Option<Instant>,
    /// What the scan found, followed by any image added since.
    found: Found,
    /// How many of the entries the scan found.
    scanned: usize,
    /// Every entry the scan found is still among the entries.
    whole: bool,
    /// Entries ordered by the bytes of their names, to find an entry by its name.
    by_name: Vec<u32>,
    orders: Vec<(ImageSiblingSort, String, Arc<Order>)>,
}

impl Listing {
    fn new(dir: ResourceUri, stamp: Option<i64>, found: Found, scan_time: Duration) -> Self {
        let scanned = found.names.len();
        let mut by_name: Vec<u32> = (0..scanned as u32).collect();
        by_name.sort_unstable_by(|&a, &b| found.names.get(a).cmp(found.names.get(b)));
        Self {
            dir,
            stamp,
            scanned_at: Instant::now(),
            scan_time,
            left_alone_until: None,
            found,
            scanned,
            whole: true,
            by_name,
            orders: Vec::new(),
        }
    }

    /// Whether the listing is used as it is for a directory whose time stamp is now `stamp`.
    fn is_current(&self, stamp: Option<i64>, trust: Trust) -> bool {
        let left_alone = self
            .left_alone_until
            .is_some_and(|until| Instant::now() < until);
        left_alone
            || (self.stamp == stamp && self.scanned_at.elapsed() < trust.after(self.scan_time))
    }

    /// Has the listing used as it is for a while: a scan of the directory was given up with
    /// its request after `spent`. A scan is not tried again before one would be due had this
    /// one been finished, so that a directory slow to scan is not scanned without end for
    /// requests that do not wait for it.
    fn leave_alone(&mut self, spent: Duration, trust: Trust) {
        self.left_alone_until = Some(Instant::now() + trust.after(self.scan_time.max(spent)));
    }

    /// Whether a new scan found exactly what the scan of this listing found.
    fn same_as(&self, found: &Found) -> bool {
        let count = found.names.len();
        self.whole
            && self.scanned == count
            && self.found.truncated == found.truncated
            && self.found.links == found.links
            && self.found.names.ends[..count] == found.names.ends[..]
            && self.found.names.text.as_bytes()[..found.names.text.len()]
                == *found.names.text.as_bytes()
            && self.found.sizes[..count] == found.sizes[..]
            && self.found.modified[..count] == found.modified[..]
    }

    fn find(&self, name: &str) -> Option<u32> {
        self.by_name
            .binary_search_by(|&entry| self.found.names.get(entry).cmp(name))
            .ok()
            .map(|position| self.by_name[position])
    }

    fn size(&self, entry: u32) -> Option<u64> {
        Some(self.found.sizes[entry as usize]).filter(|size| *size != NO_SIZE)
    }

    fn modified(&self, entry: u32) -> Option<i64> {
        Some(self.found.modified[entry as usize]).filter(|time| *time != NO_TIME)
    }

    /// The entry as the scan reported it.
    fn child(&self, entry: u32) -> DirChild<'_> {
        DirChild {
            name: self.found.names.get(entry),
            kind: ResourceKind::File,
            is_link: self.found.links.binary_search(&entry).is_ok(),
            size_bytes: self.size(entry),
            modified_at: self.modified(entry),
            attrs: Default::default(),
        }
    }

    /// Adds an image the scan did not come to, so that it is found among its siblings.
    fn add(&mut self, name: &str, size: Option<u64>, modified: Option<i64>) {
        let entry = self.found.names.len() as u32;
        let position = self
            .by_name
            .partition_point(|&other| self.found.names.get(other) < name);
        self.found.push(name, size, modified, false);
        self.by_name.insert(position, entry);
        self.orders.clear();
    }

    /// Drops entries, so that every position of every order has an item again.
    fn forget(&mut self, gone: &[u32]) {
        let count = self.found.names.len();
        let mut dropped = vec![false; count];
        for &entry in gone {
            dropped[entry as usize] = true;
        }
        let mut kept = Found {
            truncated: self.found.truncated,
            ..Found::default()
        };
        let mut scanned = 0;
        for entry in (0..count as u32).filter(|&entry| !dropped[entry as usize]) {
            let child = self.child(entry);
            kept.push(
                child.name,
                child.size_bytes,
                child.modified_at,
                child.is_link,
            );
            if (entry as usize) < self.scanned {
                scanned += 1;
            }
        }
        let mut by_name: Vec<u32> = (0..kept.names.len() as u32).collect();
        by_name.sort_unstable_by(|&a, &b| kept.names.get(a).cmp(kept.names.get(b)));
        self.found = kept;
        self.scanned = scanned;
        self.whole = false;
        self.by_name = by_name;
        self.orders.clear();
    }

    fn known(&self, sort: ImageSiblingSort, locale: &str) -> Option<Arc<Order>> {
        self.orders
            .iter()
            .find(|(s, l, _)| *s == sort && l == locale)
            .map(|(_, _, order)| Arc::clone(order))
    }

    fn keep(&mut self, sort: ImageSiblingSort, locale: &str, order: Order) -> Arc<Order> {
        if self.orders.len() >= MAX_ORDERS {
            self.orders.remove(0);
        }
        let order = Arc::new(order);
        self.orders
            .push((sort, locale.to_string(), Arc::clone(&order)));
        order
    }

    fn order(
        &mut self,
        sort: ImageSiblingSort,
        locale: &str,
        collation: &CollationService,
        versions: &AtomicU64,
        give_up: &GiveUp<'_>,
    ) -> Result<Arc<Order>, AppError> {
        if let Some(order) = self.known(sort, locale) {
            return Ok(order);
        }
        let version = || versions.fetch_add(1, Ordering::Relaxed);
        // Every order ends in the order of the names, so that one comes first.
        let by_name = match self.known(ImageSiblingSort::Name, locale) {
            Some(order) => order,
            None => {
                let (entries, kind) = self.name_order(locale, collation, give_up)?;
                let order = Order {
                    version: version(),
                    entries,
                    collation: kind,
                };
                self.keep(ImageSiblingSort::Name, locale, order)
            }
        };
        let entries = match sort {
            ImageSiblingSort::Name => return Ok(by_name),
            ImageSiblingSort::MtimeDesc => {
                Self::largest_first(&by_name, |entry| self.modified(entry))
            }
            ImageSiblingSort::SizeDesc => Self::largest_first(&by_name, |entry| self.size(entry)),
        };
        let order = Order {
            version: version(),
            entries,
            collation: by_name.collation,
        };
        Ok(self.keep(sort, locale, order))
    }

    /// The entries in the order of their names in the language of `locale`, and what
    /// ordered them.
    fn name_order(
        &self,
        locale: &str,
        collation: &CollationService,
        give_up: &GiveUp<'_>,
    ) -> Result<(Vec<u32>, CollationKind), AppError> {
        let resolved = collation.collator(locale);
        if let Some(entries) = self.sorted_by_keys(resolved.collator.as_ref(), give_up)? {
            return Ok((entries, resolved.kind));
        }
        // The collator has no key for one of the names. Half an order by its rules would
        // be no order: all the names are ordered the built-in way, and the answer says so.
        let entries = self
            .sorted_by_keys(&FallbackCollator, give_up)?
            .ok_or_else(|| AppError::internal("image name collation failed"))?;
        Ok((entries, CollationKind::Fallback))
    }

    /// The entries ordered by the keys `collator` gives their names, or `None` when it has
    /// no key for one of them.
    fn sorted_by_keys(
        &self,
        collator: &dyn TextCollator,
        give_up: &GiveUp<'_>,
    ) -> Result<Option<Vec<u32>>, AppError> {
        let names = &self.found.names;
        let mut keys: Vec<u8> = Vec::new();
        let mut ends: Vec<usize> = Vec::with_capacity(names.len());
        for entry in 0..names.len() as u32 {
            if entry % 1024 == 0 && give_up.now() {
                return Err(cancelled());
            }
            if !collator.sort_key(names.get(entry), &mut keys) {
                return Ok(None);
            }
            ends.push(keys.len());
        }
        let key = |entry: u32| {
            let entry = entry as usize;
            let start = match entry {
                0 => 0,
                _ => ends[entry - 1],
            };
            &keys[start..ends[entry]]
        };
        let mut entries: Vec<u32> = (0..names.len() as u32).collect();
        // Names the collator does not tell apart are ordered by their bytes.
        entries.sort_unstable_by(|&a, &b| {
            key(a)
                .cmp(key(b))
                .then_with(|| names.get(a).cmp(names.get(b)))
        });
        Ok(Some(entries))
    }

    /// Largest value first; images without a value last; ties in the order of the names.
    fn largest_first<T: Ord>(by_name: &Order, value: impl Fn(u32) -> Option<T>) -> Vec<u32> {
        let mut entries = by_name.entries.clone();
        entries.sort_by_key(|&entry| Reverse(value(entry)));
        entries
    }

    /// The items at `positions` of `order`. `own` is the entry of the open image and the URI
    /// it was opened with: it is listed under exactly that URI.
    fn items(
        &self,
        vfs: &dyn VfsAccessor,
        order: &Order,
        positions: Range<usize>,
        own: Option<(u32, &ResourceUri)>,
    ) -> Result<Named, AppError> {
        let wanted = &order.entries[positions];
        let children: Vec<DirChild<'_>> = wanted.iter().map(|&entry| self.child(entry)).collect();
        let uris = vfs.child_uris(&self.dir, &children)?;
        let mut items = Vec::with_capacity(wanted.len());
        let mut unnamed = Vec::new();
        for (index, &entry) in wanted.iter().enumerate() {
            let uri = match own {
                Some((own_entry, own_uri)) if own_entry == entry => Some(own_uri.as_str()),
                _ => uris
                    .get(index)
                    .and_then(Option::as_ref)
                    .map(|uri| uri.as_str()),
            };
            match uri {
                Some(uri) => items.push(ImageSiblingItem {
                    uri: uri.to_string(),
                    display_name: self.found.names.get(entry).to_string(),
                    size_bytes: self.size(entry),
                    modified_at: self.modified(entry),
                }),
                None => unnamed.push(entry),
            }
        }
        Ok(if unnamed.is_empty() {
            Named::All(items)
        } else {
            Named::AllBut(unnamed)
        })
    }
}

/// Where an image document is: its directory, and its name there.
pub(crate) struct Place {
    dir: ResourceUri,
    name: String,
}

/// The directory of the image asked about last, shared by all image documents.
pub(crate) struct SiblingDirectory {
    vfs: Arc<dyn VfsAccessor>,
    collation: Arc<CollationService>,
    listing: Mutex<Option<Listing>>,
    /// The version of the next order made.
    next_version: AtomicU64,
    trust: Trust,
}

impl SiblingDirectory {
    pub(crate) fn new(vfs: Arc<dyn VfsAccessor>, collation: Arc<CollationService>) -> Self {
        Self {
            vfs,
            collation,
            listing: Mutex::new(None),
            next_version: AtomicU64::new(1),
            trust: Trust::default(),
        }
    }

    /// Forgets the directory; the next request lists it anew.
    pub(crate) fn clear(&self) {
        *self.listing.lock().unwrap_or_else(|p| p.into_inner()) = None;
    }

    /// Where the document at `doc_uri` is, or `None` when it is in no directory.
    pub(crate) fn place_of(&self, doc_uri: &ResourceUri) -> Result<Option<Place>, AppError> {
        let entry = self.vfs.stat(doc_uri)?;
        Ok(entry.parent_uri.map(|dir| Place {
            dir,
            name: entry.name,
        }))
    }

    pub(crate) fn window(
        &self,
        doc_uri: &ResourceUri,
        place: &Place,
        args: &ImageSiblingWindowArgs,
        cancel: &CancelToken,
    ) -> Result<ImageSiblingWindow, AppError> {
        let span = Span::Around {
            center: args.center,
            radius: u64::from(args.radius.min(MAX_WINDOW_RADIUS)),
        };
        self.cut(doc_uri, place, args, span, cancel)
    }

    /// The images around the open one in the order of their names, for `image.list_siblings`.
    pub(crate) fn list(
        &self,
        doc_uri: &ResourceUri,
        place: &Place,
    ) -> Result<Vec<ImageSiblingItem>, AppError> {
        let args = ImageSiblingWindowArgs {
            sort: ImageSiblingSort::Name,
            locale: None,
            center: None,
            radius: 0,
            held: None,
            refresh: false,
        };
        let span = Span::Block {
            count: LIST_SIBLINGS_COUNT,
        };
        let window = self.cut(doc_uri, place, &args, span, &CancelToken::new())?;
        Ok(window.items)
    }

    /// The window `span` asks for, of the order `args` asks for, for the document at
    /// `doc_uri`, which is at `place`.
    fn cut(
        &self,
        doc_uri: &ResourceUri,
        place: &Place,
        args: &ImageSiblingWindowArgs,
        span: Span,
        cancel: &CancelToken,
    ) -> Result<ImageSiblingWindow, AppError> {
        let locale = args.locale.as_deref().unwrap_or("");
        let well_formed = locale.len() <= 64
            && locale
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-');
        if !well_formed {
            return Err(AppError::internal("invalid image.sibling_window locale"));
        }
        let (dir, name) = (&place.dir, place.name.as_str());
        let is_image = is_supported_image_name(name);
        let give_up = GiveUp {
            cancel,
            started: Instant::now(),
            after: self.trust.finish_within,
        };

        let mut slot = self.listing.lock().unwrap_or_else(|p| p.into_inner());
        let stamp = self.vfs.stat(dir).ok().and_then(|d| d.modified_at);
        let believed = !args.refresh
            && slot.as_ref().is_some_and(|listing| {
                listing.dir == *dir
                    && listing.is_current(stamp, self.trust)
                    // A whole listing without the open image: the image came after the
                    // scan, and the time of the directory does not show it.
                    && (!is_image || listing.found.truncated || listing.find(name).is_some())
            });
        if !believed {
            // The time stamp was read before the scan: a change during the scan shows as a
            // later stamp afterwards.
            let started = Instant::now();
            let found = match scan(self.vfs.as_ref(), dir, &give_up) {
                Ok(found) => found,
                Err(err) => {
                    if !give_up.now() {
                        // The directory cannot be gone through: nothing is known of it now.
                        slot.take_if(|listing| listing.dir == *dir);
                    } else if let Some(listing) =
                        slot.as_mut().filter(|listing| listing.dir == *dir)
                    {
                        // Given up with its request: what is listed serves a while longer.
                        listing.leave_alone(started.elapsed(), self.trust);
                    }
                    return Err(err);
                }
            };
            let scan_time = started.elapsed();
            let same = slot
                .as_ref()
                .is_some_and(|listing| listing.dir == *dir && listing.same_as(&found));
            match slot.as_mut() {
                // Nothing changed: the orders, and the windows callers hold of them, stand.
                Some(listing) if same => {
                    listing.stamp = stamp;
                    listing.scanned_at = Instant::now();
                    listing.scan_time = scan_time;
                    listing.left_alone_until = None;
                }
                _ => *slot = Some(Listing::new(dir.clone(), stamp, found, scan_time)),
            }
        }
        let Some(listing) = slot.as_mut() else {
            return Err(AppError::internal("image sibling listing missing"));
        };
        if is_image && listing.find(name).is_none() {
            // Past what one scan examines: the open image still finds itself in the order.
            let own = self.vfs.stat(doc_uri)?;
            listing.add(name, own.size_bytes, own.modified_at);
        }

        // A second time only after dropping what the directory lists but cannot name.
        for _ in 0..2 {
            let order = listing.order(
                args.sort,
                locale,
                &self.collation,
                &self.next_version,
                &give_up,
            )?;
            let total = order.entries.len() as u64;
            let own_entry = if is_image { listing.find(name) } else { None };
            let current = own_entry.and_then(|own| order.position_of(own));
            // The window the caller holds, if it is one of this order.
            let held = args
                .held
                .filter(|held| held.version == order.version)
                .map(|held| held.start..held.start.saturating_add(held.count))
                .filter(|held| held.start < held.end && held.end <= total);
            let positions = span.of(total, current, held);
            let key = ImageSiblingWindowKey {
                version: order.version,
                start: positions.start,
                count: positions.end - positions.start,
            };
            let unchanged = args.held == Some(key);
            let items = if unchanged {
                Vec::new()
            } else {
                let named = listing.items(
                    self.vfs.as_ref(),
                    &order,
                    positions.start as usize..positions.end as usize,
                    own_entry.map(|own| (own, doc_uri)),
                )?;
                match named {
                    Named::All(items) => items,
                    Named::AllBut(unnamed) => {
                        listing.forget(&unnamed);
                        continue;
                    }
                }
            };
            return Ok(ImageSiblingWindow {
                version: key.version,
                start: key.start,
                count: key.count,
                total,
                current,
                unchanged,
                items,
                scan_truncated: listing.found.truncated,
                collation: order.collation,
            });
        }
        Err(AppError::internal("image siblings could not be named"))
    }
}

/// The window of an image that has no directory to look for siblings in.
pub(crate) fn alone(this: ImageSiblingItem) -> ImageSiblingWindow {
    ImageSiblingWindow {
        version: 0,
        start: 0,
        count: 1,
        total: 1,
        current: Some(0),
        unchanged: false,
        items: vec![this],
        scan_truncated: false,
        collation: CollationKind::Fallback,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use omniview_core::{
        DirScan, FormFactor, PlatformHost, PlatformKind, PluginPolicy, ResourceHandle, VfsEntry,
        VfsProvider,
    };
    use std::sync::atomic::{AtomicI64, AtomicUsize};

    const DIR: &str = "file:///D:/album/";

    type File = (String, Option<u64>, Option<i64>);

    /// A directory held in memory. Its children are enumerated in the order they were added,
    /// which is no order at all, as a real directory may do.
    struct FakeDir {
        dir: ResourceUri,
        files: Mutex<Vec<File>>,
        stamp: AtomicI64,
        scans: AtomicUsize,
        /// How many children were given a URI.
        named: AtomicUsize,
        /// How many children one scan gets to examine.
        scan_limit: usize,
        /// Children the directory lists but has no URI for.
        unnameable: Mutex<Vec<String>>,
        /// The directory can no longer be gone through.
        fail_scans: Mutex<bool>,
    }

    impl FakeDir {
        fn new(files: Vec<File>, scan_limit: usize) -> Arc<Self> {
            Arc::new(Self {
                dir: ResourceUri::parse(DIR).unwrap(),
                files: Mutex::new(files),
                stamp: AtomicI64::new(100),
                scans: AtomicUsize::new(0),
                named: AtomicUsize::new(0),
                scan_limit,
                unnameable: Mutex::new(Vec::new()),
                fail_scans: Mutex::new(false),
            })
        }

        fn uri_of(&self, name: &str) -> ResourceUri {
            ResourceUri::parse(&format!("{DIR}{name}")).unwrap()
        }

        fn scans(&self) -> usize {
            self.scans.load(Ordering::SeqCst)
        }

        /// Changes the directory and, as a file system does when a child comes or goes, its
        /// modification time.
        fn change(&self, edit: impl FnOnce(&mut Vec<File>)) {
            self.change_unnoticed(edit);
            self.stamp.fetch_add(1, Ordering::SeqCst);
        }

        /// Changes the directory and leaves its modification time as it was.
        fn change_unnoticed(&self, edit: impl FnOnce(&mut Vec<File>)) {
            edit(&mut self.files.lock().unwrap());
        }
    }

    impl VfsAccessor for FakeDir {
        fn stat(&self, uri: &ResourceUri) -> Result<VfsEntry, AppError> {
            if *uri == self.dir {
                return Ok(VfsEntry {
                    uri: self.dir.clone(),
                    parent_uri: None,
                    name: "album".into(),
                    kind: ResourceKind::Directory,
                    size_bytes: None,
                    modified_at: Some(self.stamp.load(Ordering::SeqCst)),
                    attrs: Default::default(),
                    is_link: false,
                });
            }
            let name = uri.as_str().strip_prefix(DIR).unwrap_or_default();
            let files = self.files.lock().unwrap();
            let (_, size, modified) = files
                .iter()
                .find(|(n, _, _)| n == name)
                .ok_or_else(|| AppError::file_not_found(uri.as_str()))?;
            Ok(VfsEntry {
                uri: uri.clone(),
                parent_uri: Some(self.dir.clone()),
                name: name.to_string(),
                kind: ResourceKind::File,
                size_bytes: *size,
                modified_at: *modified,
                attrs: Default::default(),
                is_link: false,
            })
        }

        fn list_dir(&self, _dir: &ResourceUri) -> Result<Vec<VfsEntry>, AppError> {
            panic!("a sibling listing scans; it never asks for a bounded, sorted listing");
        }

        fn scan_dir(
            &self,
            _dir: &ResourceUri,
            max_children: usize,
            cancel: &CancelToken,
            visit: &mut dyn FnMut(DirChild<'_>),
        ) -> Result<DirScan, AppError> {
            self.scans.fetch_add(1, Ordering::SeqCst);
            if *self.fail_scans.lock().unwrap() {
                return Err(AppError::permission_denied(DIR));
            }
            let files = self.files.lock().unwrap();
            let limit = max_children.min(self.scan_limit);
            for (name, size, modified) in files.iter().take(limit) {
                if cancel.is_cancelled() {
                    return Err(AppError::internal("directory scan cancelled"));
                }
                visit(DirChild {
                    name,
                    kind: ResourceKind::File,
                    is_link: false,
                    size_bytes: *size,
                    modified_at: *modified,
                    attrs: Default::default(),
                });
            }
            Ok(DirScan {
                truncated: files.len() > limit,
                skipped: 0,
                examined: limit.min(files.len()) as u64,
            })
        }

        /// As a file system does it: from the names alone, whether or not the children are
        /// still there.
        fn child_uris(
            &self,
            _dir: &ResourceUri,
            children: &[DirChild<'_>],
        ) -> Result<Vec<Option<ResourceUri>>, AppError> {
            self.named.fetch_add(children.len(), Ordering::SeqCst);
            let unnameable = self.unnameable.lock().unwrap();
            Ok(children
                .iter()
                .map(|child| {
                    (!unnameable.iter().any(|name| name == child.name))
                        .then(|| self.uri_of(child.name))
                })
                .collect())
        }

        fn open_read(&self, uri: &ResourceUri) -> Result<Box<dyn ResourceHandle>, AppError> {
            Err(AppError::invalid_uri(uri.as_str()))
        }
    }

    /// A listing is given up on only when the tests say so, and work for a cancelled request
    /// is finished.
    const PATIENT: Trust = Trust {
        least: Duration::from_secs(3600),
        per_scan_time: 0,
        finish_within: Duration::from_secs(3600),
    };

    fn directory(vfs: &Arc<FakeDir>) -> SiblingDirectory {
        directory_with(vfs, CollationService::fallback_only(), PATIENT)
    }

    /// Asks the way an image document does: it finds where it is, then asks from there.
    trait AsDocument {
        fn ask(
            &self,
            open: &ResourceUri,
            args: &ImageSiblingWindowArgs,
            cancel: &CancelToken,
        ) -> Result<ImageSiblingWindow, AppError>;
        fn ask_list(&self, open: &ResourceUri) -> Result<Vec<ImageSiblingItem>, AppError>;
    }

    impl AsDocument for SiblingDirectory {
        fn ask(
            &self,
            open: &ResourceUri,
            args: &ImageSiblingWindowArgs,
            cancel: &CancelToken,
        ) -> Result<ImageSiblingWindow, AppError> {
            let place = self.place_of(open)?.expect("the image is in a directory");
            self.window(open, &place, args, cancel)
        }

        fn ask_list(&self, open: &ResourceUri) -> Result<Vec<ImageSiblingItem>, AppError> {
            let place = self.place_of(open)?.expect("the image is in a directory");
            self.list(open, &place)
        }
    }

    fn directory_with(
        vfs: &Arc<FakeDir>,
        collation: CollationService,
        trust: Trust,
    ) -> SiblingDirectory {
        SiblingDirectory {
            trust,
            ..SiblingDirectory::new(Arc::clone(vfs) as Arc<dyn VfsAccessor>, Arc::new(collation))
        }
    }

    fn args(sort: ImageSiblingSort, center: Option<u64>, radius: u32) -> ImageSiblingWindowArgs {
        ImageSiblingWindowArgs {
            sort,
            locale: Some("en".into()),
            center,
            radius,
            held: None,
            refresh: false,
        }
    }

    fn key_of(window: &ImageSiblingWindow) -> Option<ImageSiblingWindowKey> {
        Some(ImageSiblingWindowKey {
            version: window.version,
            start: window.start,
            count: window.count,
        })
    }

    fn names(window: &ImageSiblingWindow) -> Vec<&str> {
        window
            .items
            .iter()
            .map(|item| item.display_name.as_str())
            .collect()
    }

    /// 2,600 photos whose enumeration order, sizes and times are all unrelated to their names.
    /// Sizes and times repeat, so the orders by them have ties.
    fn album() -> Vec<File> {
        (0..2600u64)
            .map(|i| {
                let n = (i * 7919) % 2600;
                (
                    format!("IMG_{n}.jpg"),
                    Some(1000 + (n * 37) % 500),
                    Some(1_700_000_000 + ((n * 101) % 900) as i64),
                )
            })
            .collect()
    }

    /// The expected order, worked out independently of the code under test.
    fn reference(files: &[File], sort: ImageSiblingSort) -> Vec<String> {
        let name_key = |name: &str| {
            let mut key = Vec::new();
            assert!(FallbackCollator.sort_key(name, &mut key));
            (key, name.to_string())
        };
        let mut rows: Vec<&File> = files.iter().collect();
        rows.sort_by_key(|(name, size, modified)| match sort {
            ImageSiblingSort::Name => (0, name_key(name)),
            ImageSiblingSort::SizeDesc => {
                (i128::MAX - i128::from(size.unwrap_or(0)), name_key(name))
            }
            ImageSiblingSort::MtimeDesc => (
                i128::MAX - i128::from(modified.unwrap_or(0)),
                name_key(name),
            ),
        });
        rows.into_iter().map(|(name, _, _)| name.clone()).collect()
    }

    #[test]
    fn windows_follow_the_whole_order_of_a_directory_far_larger_than_one_window() {
        let files = album();
        let vfs = FakeDir::new(files.clone(), usize::MAX);
        let siblings = directory(&vfs);
        let cancel = CancelToken::new();
        for sort in [
            ImageSiblingSort::Name,
            ImageSiblingSort::MtimeDesc,
            ImageSiblingSort::SizeDesc,
        ] {
            let expected = reference(&files, sort);
            if sort == ImageSiblingSort::Name {
                // Digit runs by value: IMG_2 before IMG_10, which byte order would reverse.
                assert_eq!(expected[..3], ["IMG_0.jpg", "IMG_1.jpg", "IMG_2.jpg"]);
                assert_eq!(expected[2599], "IMG_2599.jpg");
            }
            // From the first, an inner, the last image, and around every edge of the first
            // window: the neighbours are those of the whole order.
            for position in [0usize, 1, 199, 200, 201, 399, 400, 401, 1300, 2598, 2599] {
                let open = vfs.uri_of(&expected[position]);
                let window = siblings
                    .ask(&open, &args(sort, None, 200), &cancel)
                    .unwrap();
                assert_eq!(window.total, 2600);
                assert_eq!(window.current, Some(position as u64), "{sort:?}");
                let start = position.saturating_sub(200);
                let end = (position + 201).min(2600);
                assert_eq!(
                    (window.start, window.count),
                    (start as u64, (end - start) as u64)
                );
                assert_eq!(
                    names(&window),
                    expected[start..end],
                    "{sort:?} at {position}"
                );
                assert_eq!(window.items[position - start].uri, open.as_str());
                assert!(!window.scan_truncated && !window.unchanged);
                assert_eq!(window.collation, CollationKind::Fallback);
            }
            // The two ends of the order, asked for by position from somewhere in the middle.
            let open = vfs.uri_of(&expected[1300]);
            let first = siblings
                .ask(&open, &args(sort, Some(0), 3), &cancel)
                .unwrap();
            assert_eq!(names(&first), expected[..4]);
            assert_eq!((first.start, first.current), (0, Some(1300)));
            let last = siblings
                .ask(&open, &args(sort, Some(2599), 3), &cancel)
                .unwrap();
            assert_eq!(names(&last), expected[2596..]);
            // A position past the end is the end.
            let beyond = siblings
                .ask(&open, &args(sort, Some(9_999_999), 3), &cancel)
                .unwrap();
            assert_eq!(names(&beyond), expected[2596..]);
        }
        // One scan served every sort and every window.
        assert_eq!(vfs.scans(), 1);
    }

    #[test]
    fn a_window_is_as_wide_as_asked_up_to_the_limit_and_only_its_images_get_uris() {
        let files = album();
        let vfs = FakeDir::new(files.clone(), usize::MAX);
        let siblings = directory(&vfs);
        let expected = reference(&files, ImageSiblingSort::Name);
        let open = vfs.uri_of(&expected[1000]);
        let window = |radius: u32| {
            siblings
                .ask(
                    &open,
                    &args(ImageSiblingSort::Name, None, radius),
                    &CancelToken::new(),
                )
                .unwrap()
        };
        let alone = window(0);
        assert_eq!(names(&alone), [expected[1000].as_str()]);
        assert_eq!((alone.start, alone.count, alone.total), (1000, 1, 2600));
        assert_eq!(names(&window(2)), expected[998..1003]);
        assert_eq!(vfs.named.load(Ordering::SeqCst), 1 + 5);

        let widest = window(u32::MAX);
        assert_eq!(widest.count, u64::from(2 * MAX_WINDOW_RADIUS + 1));
        assert_eq!(names(&widest), expected[800..1201]);
    }

    #[test]
    fn a_window_that_follows_the_open_image_is_kept_while_the_image_is_well_inside_it() {
        let files = album();
        let vfs = FakeDir::new(files.clone(), usize::MAX);
        let siblings = directory(&vfs);
        let expected = reference(&files, ImageSiblingSort::Name);
        let cancel = CancelToken::new();

        // A viewer: it holds one window, and with every image it opens it asks whether
        // that window still serves. Returns the positions at which it was sent another.
        let walk = |positions: &mut dyn Iterator<Item = usize>,
                    held: &mut Option<ImageSiblingWindow>| {
            let mut sent = Vec::new();
            for position in positions {
                let answer = siblings
                    .ask(
                        &vfs.uri_of(&expected[position]),
                        &ImageSiblingWindowArgs {
                            held: held.as_ref().and_then(key_of),
                            ..args(ImageSiblingSort::Name, None, 200)
                        },
                        &cancel,
                    )
                    .unwrap();
                assert_eq!(answer.current, Some(position as u64));
                assert_eq!(answer.total, 2600);
                if answer.unchanged {
                    let kept = held.as_ref().unwrap();
                    assert!(answer.items.is_empty());
                    assert_eq!(
                        (answer.version, answer.start, answer.count),
                        (kept.version, kept.start, kept.count)
                    );
                } else {
                    assert_eq!(answer.items.len() as u64, answer.count);
                    sent.push(position);
                    *held = Some(answer);
                }
                // Whichever window it holds now has the image and both its neighbours.
                let window = held.as_ref().unwrap();
                let start = window.start as usize;
                for near in position.saturating_sub(1)..=(position + 1).min(2599) {
                    assert_eq!(window.items[near - start].display_name, expected[near]);
                }
            }
            sent
        };

        // Forwards: a new window every 151 steps, when fewer than 50 images are ahead.
        let mut held = None;
        assert_eq!(walk(&mut (1000..=1400), &mut held), [1000, 1151, 1302]);
        let window = held.as_ref().unwrap();
        assert_eq!((window.start, window.count), (1102, 401));
        // And back, at once: the same the other way round.
        assert_eq!(walk(&mut (1000..1400).rev(), &mut held), [1151, 1000]);
        assert_eq!(held.as_ref().unwrap().start, 800);

        // A window at an end of the order is kept right up to that end.
        let mut held = None;
        assert_eq!(walk(&mut (0..=30).rev(), &mut held), [30]);
        let mut held = None;
        assert_eq!(walk(&mut (2580..=2599), &mut held), [2580]);
        let window = held.as_ref().unwrap();
        assert_eq!((window.start, window.count), (2380, 220));

        // A jump out of the window held, or close to an edge of it, is answered with another.
        assert_eq!(
            walk(&mut [2000usize, 2190].into_iter(), &mut held),
            [2000, 2190]
        );
        assert_eq!(walk(&mut [1801usize].into_iter(), &mut held), [1801]);
        // A jump within it is not.
        assert!(walk(&mut [1900usize, 1700, 1801].into_iter(), &mut held).is_empty());

        // What is no window of this order is not kept, whatever it claims to cover.
        let version = held.as_ref().unwrap().version;
        for claimed in [
            ImageSiblingWindowKey {
                version,
                start: 1700,
                count: 0,
            },
            ImageSiblingWindowKey {
                version,
                start: 2500,
                count: 401,
            },
            ImageSiblingWindowKey {
                version: version + 1000,
                start: 1601,
                count: 401,
            },
            ImageSiblingWindowKey {
                version,
                start: u64::MAX,
                count: u64::MAX,
            },
        ] {
            let answer = siblings
                .ask(
                    &vfs.uri_of(&expected[1801]),
                    &ImageSiblingWindowArgs {
                        held: Some(claimed),
                        ..args(ImageSiblingSort::Name, None, 200)
                    },
                    &cancel,
                )
                .unwrap();
            assert!(!answer.unchanged, "{claimed:?}");
            assert_eq!((answer.start, answer.items.len()), (1601, 401));
        }
        assert_eq!(vfs.scans(), 1);
    }

    #[test]
    fn a_held_window_is_answered_unchanged_until_the_directory_changes() {
        let vfs = FakeDir::new(album(), usize::MAX);
        let siblings = directory(&vfs);
        let cancel = CancelToken::new();
        let open = vfs.uri_of("IMG_1300.jpg");
        let mut request = args(ImageSiblingSort::Name, None, 50);
        let first = siblings.ask(&open, &request, &cancel).unwrap();
        assert_eq!(first.items.len(), 101);
        let named = vfs.named.load(Ordering::SeqCst);

        request.held = key_of(&first);
        let again = siblings.ask(&open, &request, &cancel).unwrap();
        assert!(again.unchanged && again.items.is_empty());
        assert_eq!(
            (
                again.version,
                again.start,
                again.count,
                again.total,
                again.current
            ),
            (first.version, first.start, first.count, 2600, Some(1300))
        );
        assert_eq!(vfs.scans(), 1);
        assert_eq!(vfs.named.load(Ordering::SeqCst), named);

        // Another window of the same order is not the one held.
        let moved = siblings
            .ask(
                &open,
                &ImageSiblingWindowArgs {
                    center: Some(1400),
                    ..request.clone()
                },
                &cancel,
            )
            .unwrap();
        assert!(!moved.unchanged);
        assert_eq!(moved.version, first.version);
        assert_eq!(moved.items.len(), 101);

        // Nor is the same range of another order, or of the order of another language.
        let middle = Some(1300);
        for other in [
            ImageSiblingWindowArgs {
                sort: ImageSiblingSort::SizeDesc,
                center: middle,
                ..request.clone()
            },
            ImageSiblingWindowArgs {
                sort: ImageSiblingSort::MtimeDesc,
                center: middle,
                ..request.clone()
            },
            ImageSiblingWindowArgs {
                locale: Some("de".into()),
                center: middle,
                ..request.clone()
            },
        ] {
            let window = siblings.ask(&open, &other, &cancel).unwrap();
            assert_eq!((window.start, window.count), (first.start, first.count));
            assert!(!window.unchanged, "{:?} {:?}", other.sort, other.locale);
            assert_ne!(window.version, first.version);
            assert_eq!(window.items.len(), 101);
        }
        // Coming back to the first order finds the held window as it was.
        assert!(siblings.ask(&open, &request, &cancel).unwrap().unchanged);

        // A file appears just before the open image: positions shift and the window is new.
        vfs.change(|files| files.push(("IMG_1299b.jpg".into(), Some(1), Some(1))));
        let after = siblings.ask(&open, &request, &cancel).unwrap();
        assert!(!after.unchanged);
        assert_ne!(after.version, first.version);
        assert_eq!((after.total, after.current), (2601, Some(1301)));
        assert!(names(&after).contains(&"IMG_1299b.jpg"));
        assert_eq!(vfs.scans(), 2);

        // A deleted image is gone after the next look.
        vfs.change(|files| files.retain(|(name, _, _)| name != "IMG_1301.jpg"));
        let after = siblings.ask(&open, &request, &cancel).unwrap();
        assert_eq!(after.total, 2600);
        assert!(!names(&after).contains(&"IMG_1301.jpg"));

        // Forgetting the directory lists it anew.
        let scans = vfs.scans();
        siblings.clear();
        siblings.ask(&open, &request, &cancel).unwrap();
        assert_eq!(vfs.scans(), scans + 1);
    }

    #[test]
    fn changes_the_directory_does_not_show_are_found_by_looking_again() {
        let vfs = FakeDir::new(album(), usize::MAX);
        let siblings = directory(&vfs);
        let cancel = CancelToken::new();
        let request = args(ImageSiblingSort::Name, None, 2);
        siblings
            .ask(&vfs.uri_of("IMG_10.jpg"), &request, &cancel)
            .unwrap();

        // An image opened that the listing lacks: it was added since, so look again.
        vfs.change_unnoticed(|files| files.push(("IMG_10b.jpg".into(), Some(5), Some(5))));
        let window = siblings
            .ask(&vfs.uri_of("IMG_10b.jpg"), &request, &cancel)
            .unwrap();
        assert_eq!(vfs.scans(), 2);
        assert_eq!((window.total, window.current), (2601, Some(11)));
        assert_eq!(
            names(&window),
            [
                "IMG_9.jpg",
                "IMG_10.jpg",
                "IMG_10b.jpg",
                "IMG_11.jpg",
                "IMG_12.jpg"
            ]
        );

        // A deleted image stays listed, at its position, for as long as the listing is
        // believed: every position of a window has its item.
        vfs.change_unnoticed(|files| files.retain(|(name, _, _)| name != "IMG_11.jpg"));
        let open = vfs.uri_of("IMG_12.jpg");
        let stale = siblings.ask(&open, &request, &cancel).unwrap();
        assert_eq!(vfs.scans(), 2);
        assert_eq!(
            (stale.total, stale.current, stale.start),
            (2601, Some(13), 11)
        );
        assert_eq!(
            names(&stale),
            [
                "IMG_10b.jpg",
                "IMG_11.jpg",
                "IMG_12.jpg",
                "IMG_13.jpg",
                "IMG_14.jpg"
            ]
        );

        // A caller that found it gone asks to look again.
        let fresh = siblings
            .ask(
                &open,
                &ImageSiblingWindowArgs {
                    refresh: true,
                    held: key_of(&stale),
                    ..request.clone()
                },
                &cancel,
            )
            .unwrap();
        assert_eq!(vfs.scans(), 3);
        assert!(!fresh.unchanged);
        assert_eq!(
            (fresh.total, fresh.current, fresh.start),
            (2600, Some(12), 10)
        );
        assert_eq!(
            names(&fresh),
            [
                "IMG_10.jpg",
                "IMG_10b.jpg",
                "IMG_12.jpg",
                "IMG_13.jpg",
                "IMG_14.jpg"
            ]
        );

        // Looking again at a directory that is as it was keeps the window the caller holds.
        let same = siblings
            .ask(
                &open,
                &ImageSiblingWindowArgs {
                    refresh: true,
                    held: key_of(&fresh),
                    ..request.clone()
                },
                &cancel,
            )
            .unwrap();
        assert_eq!(vfs.scans(), 4);
        assert!(same.unchanged);
        assert_eq!(same.version, fresh.version);
    }

    #[test]
    fn a_listing_is_given_up_on_after_a_while_and_kept_if_the_directory_is_as_it_was() {
        let vfs = FakeDir::new(album(), usize::MAX);
        // No listing is believed for any time: every request scans.
        let siblings = directory_with(
            &vfs,
            CollationService::fallback_only(),
            Trust {
                least: Duration::ZERO,
                ..PATIENT
            },
        );
        let cancel = CancelToken::new();
        let open = vfs.uri_of("IMG_7.jpg");
        let mut request = args(ImageSiblingSort::SizeDesc, None, 3);
        let first = siblings.ask(&open, &request, &cancel).unwrap();
        request.held = key_of(&first);
        for scans in 2..5 {
            let again = siblings.ask(&open, &request, &cancel).unwrap();
            assert_eq!(vfs.scans(), scans);
            assert!(again.unchanged);
            assert_eq!(again.version, first.version);
        }

        // A file rewritten in place: nothing was added or removed, so the time of the
        // directory stands, but the order by size is another.
        vfs.change_unnoticed(|files| {
            let file = files.iter_mut().find(|(name, _, _)| name == "IMG_7.jpg");
            file.unwrap().1 = Some(9_000_000);
        });
        let after = siblings.ask(&open, &request, &cancel).unwrap();
        assert!(!after.unchanged);
        assert_ne!(after.version, first.version);
        assert_eq!((after.current, after.start), (Some(0), 0));
        assert_eq!(after.items[0].display_name, "IMG_7.jpg");
        assert_eq!(after.items[0].size_bytes, Some(9_000_000));
    }

    #[test]
    fn the_open_image_finds_itself_in_a_directory_too_large_to_scan_whole() {
        let files: Vec<_> = ["c.png", "a.png", "e.png", "z.png", "d.png", "b.png"]
            .iter()
            .map(|name| (name.to_string(), Some(name.len() as u64), Some(7)))
            .collect();
        // A scan examines the first three children only.
        let vfs = FakeDir::new(files, 3);
        let siblings = directory(&vfs);
        let cancel = CancelToken::new();
        let request = args(ImageSiblingSort::Name, None, 10);

        let seen = siblings
            .ask(&vfs.uri_of("a.png"), &request, &cancel)
            .unwrap();
        assert!(seen.scan_truncated);
        assert_eq!(names(&seen), ["a.png", "c.png", "e.png"]);

        // Never examined, yet listed at its place, with its own size and time.
        let unseen = siblings
            .ask(&vfs.uri_of("d.png"), &request, &cancel)
            .unwrap();
        assert!(unseen.scan_truncated);
        assert_eq!(names(&unseen), ["a.png", "c.png", "d.png", "e.png"]);
        assert_eq!(unseen.current, Some(2));
        let own = &unseen.items[2];
        assert_eq!(own.uri, format!("{DIR}d.png"));
        assert_eq!((own.size_bytes, own.modified_at), (Some(5), Some(7)));
        assert_ne!(unseen.version, seen.version);

        // The images found that way stay, and scanning again would find no more of them:
        // the directory was gone through once.
        let another = siblings
            .ask(&vfs.uri_of("b.png"), &request, &cancel)
            .unwrap();
        assert_eq!(
            names(&another),
            ["a.png", "b.png", "c.png", "d.png", "e.png"]
        );
        assert_eq!(another.current, Some(1));
        assert_eq!(vfs.scans(), 1);
    }

    #[test]
    fn a_child_the_directory_cannot_name_is_left_out_and_every_position_keeps_its_item() {
        let files: Vec<_> = ["c.png", "a.png", "e.png", "b.png", "d.png"]
            .iter()
            .map(|name| (name.to_string(), Some(1), Some(1)))
            .collect();
        let vfs = FakeDir::new(files, usize::MAX);
        vfs.unnameable.lock().unwrap().push("b.png".into());
        let siblings = directory(&vfs);
        let window = siblings
            .ask(
                &vfs.uri_of("d.png"),
                &args(ImageSiblingSort::Name, None, 10),
                &CancelToken::new(),
            )
            .unwrap();
        assert_eq!(names(&window), ["a.png", "c.png", "d.png", "e.png"]);
        assert_eq!(
            (window.start, window.count, window.total, window.current),
            (0, 4, 4, Some(2))
        );
        assert_eq!(window.items[2].uri, format!("{DIR}d.png"));

        // The open image is listed under the URI it was opened with, whatever the
        // directory says of it.
        vfs.unnameable.lock().unwrap().push("d.png".into());
        siblings.clear();
        let window = siblings
            .ask(
                &vfs.uri_of("d.png"),
                &args(ImageSiblingSort::Name, None, 10),
                &CancelToken::new(),
            )
            .unwrap();
        assert_eq!(names(&window), ["a.png", "c.png", "d.png", "e.png"]);
    }

    #[test]
    fn a_document_that_is_an_image_only_by_content_has_no_place_among_the_names() {
        let files = vec![
            ("b.png".to_string(), Some(2), Some(2)),
            ("photo.dat".to_string(), Some(9), Some(9)),
            ("notes.txt".to_string(), Some(1), Some(1)),
            ("a.JPG".to_string(), Some(3), Some(3)),
        ];
        let vfs = FakeDir::new(files, usize::MAX);
        let siblings = directory(&vfs);
        let window = siblings
            .ask(
                &vfs.uri_of("photo.dat"),
                &args(ImageSiblingSort::Name, None, 10),
                &CancelToken::new(),
            )
            .unwrap();
        assert_eq!(names(&window), ["a.JPG", "b.png"]);
        assert_eq!((window.total, window.current), (2, None));
        assert_eq!(
            siblings
                .ask_list(&vfs.uri_of("photo.dat"))
                .unwrap()
                .iter()
                .map(|item| item.display_name.as_str())
                .collect::<Vec<_>>(),
            ["a.JPG", "b.png"]
        );
        // It is not looked for among the images, so asking again does not scan again.
        assert_eq!(vfs.scans(), 1);
    }

    #[test]
    fn equal_name_keys_have_the_same_neighbours_after_reenumeration() {
        let expected = [
            "IMG_6.jpg",
            "IMG_007.JPG",
            "IMG_7.jpg",
            "img_07.jpg",
            "IMG_8.jpg",
        ];
        let files = expected
            .iter()
            .rev()
            .map(|name| (name.to_string(), Some(1), Some(1)))
            .collect();
        let vfs = FakeDir::new(files, usize::MAX);
        let siblings = directory(&vfs);
        for _ in 0..2 {
            for sort in [
                ImageSiblingSort::Name,
                ImageSiblingSort::MtimeDesc,
                ImageSiblingSort::SizeDesc,
            ] {
                let window = siblings
                    .ask(
                        &vfs.uri_of("IMG_7.jpg"),
                        &args(sort, None, 2),
                        &CancelToken::new(),
                    )
                    .unwrap();
                assert_eq!(names(&window), expected);
                assert_eq!(window.current, Some(2));
            }
            vfs.change(|files| files.reverse());
        }
    }

    #[test]
    fn ties_keep_the_order_of_the_names_and_images_without_a_value_come_last() {
        let files = vec![
            ("d.png".to_string(), Some(10), None),
            ("b.png".to_string(), Some(30), Some(5)),
            ("a.png".to_string(), None, Some(5)),
            ("c.png".to_string(), Some(30), Some(9)),
            ("E.png".to_string(), Some(10), Some(5)),
            ("f.png".to_string(), Some(0), Some(0)),
        ];
        let vfs = FakeDir::new(files, usize::MAX);
        let siblings = directory(&vfs);
        let open = vfs.uri_of("a.png");
        let order = |sort| {
            let window = siblings
                .ask(&open, &args(sort, Some(0), 10), &CancelToken::new())
                .unwrap();
            window
                .items
                .iter()
                .map(|item| item.display_name.clone())
                .collect::<Vec<_>>()
        };
        assert_eq!(
            order(ImageSiblingSort::Name),
            ["a.png", "b.png", "c.png", "d.png", "E.png", "f.png"]
        );
        // A size of nothing and a time of nothing are values; only the unknown come last.
        assert_eq!(
            order(ImageSiblingSort::SizeDesc),
            ["b.png", "c.png", "d.png", "E.png", "f.png", "a.png"]
        );
        assert_eq!(
            order(ImageSiblingSort::MtimeDesc),
            ["c.png", "a.png", "b.png", "E.png", "f.png", "d.png"]
        );
        let window = siblings
            .ask(
                &open,
                &args(ImageSiblingSort::Name, None, 10),
                &CancelToken::new(),
            )
            .unwrap();
        let sizes: Vec<_> = window.items.iter().map(|item| item.size_bytes).collect();
        assert_eq!(
            sizes,
            [None, Some(30), Some(30), Some(10), Some(10), Some(0)]
        );
        assert_eq!(window.items[3].modified_at, None);
    }

    #[test]
    fn the_older_list_keeps_its_size_and_has_the_open_image_in_its_middle_where_it_can() {
        let files: Vec<_> = (0..5000u64)
            .map(|i| (format!("{:04}.jpg", (i * 7919) % 5000), Some(1), None))
            .collect();
        let vfs = FakeDir::new(files, usize::MAX);
        let siblings = directory(&vfs);
        let list = |open: &str| {
            let items = siblings.ask_list(&vfs.uri_of(open)).unwrap();
            let own = items
                .iter()
                .position(|item| item.uri == format!("{DIR}{open}"));
            let first = items[0].display_name.clone();
            let last = items[items.len() - 1].display_name.clone();
            (items.len(), first, last, own)
        };
        assert_eq!(
            list("2500.jpg"),
            (2000, "1500.jpg".into(), "3499.jpg".into(), Some(1000))
        );
        // Near an end the list is as long, and reaches that end.
        assert_eq!(
            list("0010.jpg"),
            (2000, "0000.jpg".into(), "1999.jpg".into(), Some(10))
        );
        assert_eq!(
            list("4990.jpg"),
            (2000, "3000.jpg".into(), "4999.jpg".into(), Some(1990))
        );
        assert_eq!(vfs.scans(), 1);

        // A directory with fewer images is listed whole.
        let few = FakeDir::new(album(), usize::MAX);
        assert_eq!(
            directory(&few)
                .ask_list(&few.uri_of("IMG_2599.jpg"))
                .unwrap()
                .len(),
            2600.min(LIST_SIBLINGS_COUNT as usize)
        );
        let fewer: Vec<File> = album().into_iter().take(7).collect();
        let name = fewer[3].0.clone();
        let fewer = FakeDir::new(fewer, usize::MAX);
        assert_eq!(
            directory(&fewer)
                .ask_list(&fewer.uri_of(&name))
                .unwrap()
                .len(),
            7
        );
    }

    #[test]
    fn a_malformed_locale_is_refused_before_anything_is_looked_at() {
        let vfs = FakeDir::new(album(), usize::MAX);
        let siblings = directory(&vfs);
        let open = vfs.uri_of("IMG_1.jpg");
        let mut request = args(ImageSiblingSort::Name, None, 1);
        for malformed in ["en_US.UTF-8", "zh CN", "en;rm", &"x".repeat(65)] {
            request.locale = Some(malformed.into());
            assert!(siblings.ask(&open, &request, &CancelToken::new()).is_err());
        }
        assert_eq!(vfs.scans(), 0);
        request.locale = Some("x".repeat(64));
        assert!(siblings.ask(&open, &request, &CancelToken::new()).is_ok());
    }

    #[test]
    fn short_work_for_a_cancelled_request_is_finished_and_serves_the_next_one() {
        let vfs = FakeDir::new(album(), usize::MAX);
        let siblings = directory(&vfs);
        let request = args(ImageSiblingSort::Name, None, 1);
        // The image is closed again before its request is even looked at, as when stepping
        // fast. The directory is listed and ordered all the same.
        let closed = CancelToken::new();
        closed.cancel();
        let unheard = siblings
            .ask(&vfs.uri_of("IMG_1.jpg"), &request, &closed)
            .unwrap();
        assert_eq!((unheard.total, unheard.current), (2600, Some(1)));
        assert_eq!(vfs.scans(), 1);
        // The next image finds both made.
        let next = siblings
            .ask(&vfs.uri_of("IMG_2.jpg"), &request, &CancelToken::new())
            .unwrap();
        assert_eq!((next.version, next.current), (unheard.version, Some(2)));
        assert_eq!(vfs.scans(), 1);

        // So with a directory that has changed.
        vfs.change(|files| files.push(("IMG_2b.jpg".into(), Some(1), Some(1))));
        let unheard = siblings
            .ask(&vfs.uri_of("IMG_2.jpg"), &request, &closed)
            .unwrap();
        assert_eq!(unheard.total, 2601);
        let next = siblings
            .ask(&vfs.uri_of("IMG_3.jpg"), &request, &CancelToken::new())
            .unwrap();
        assert_eq!((next.version, next.current), (unheard.version, Some(4)));
        assert_eq!(vfs.scans(), 2);
    }

    #[test]
    fn long_work_is_given_up_with_its_request_and_what_was_listed_is_left_alone_a_while() {
        let vfs = FakeDir::new(album(), usize::MAX);
        // No work is short: a cancelled request is given up as soon as it is looked at.
        let siblings = directory_with(
            &vfs,
            CollationService::fallback_only(),
            Trust {
                finish_within: Duration::ZERO,
                ..PATIENT
            },
        );
        let open = vfs.uri_of("IMG_1.jpg");
        let request = args(ImageSiblingSort::Name, None, 1);
        let closed = CancelToken::new();
        closed.cancel();

        // A first scan given up leaves nothing: the next request scans from the start.
        assert!(siblings.ask(&open, &request, &closed).is_err());
        assert!(siblings.listing.lock().unwrap().is_none());
        let first = siblings.ask(&open, &request, &CancelToken::new()).unwrap();
        assert_eq!((first.total, vfs.scans()), (2600, 2));

        // The order of another language given up: the listing stays, the order is not kept.
        let mut german = request.clone();
        german.locale = Some("de".into());
        assert!(siblings.ask(&open, &german, &closed).is_err());
        assert_eq!(vfs.scans(), 2);
        let ordered = siblings.ask(&open, &german, &CancelToken::new()).unwrap();
        assert_ne!(ordered.version, first.version);
        assert_eq!(ordered.current, Some(1));

        // A scan of the changed directory given up: what was listed is still served, and
        // the directory is not scanned again before a scan would be due again.
        vfs.change(|files| files.push(("IMG_1b.jpg".into(), Some(1), Some(1))));
        assert!(siblings.ask(&open, &request, &closed).is_err());
        assert_eq!(vfs.scans(), 3);
        {
            let slot = siblings.listing.lock().unwrap();
            let listing = slot.as_ref().expect("the listing is kept");
            assert_eq!(listing.found.names.len(), 2600);
            // The time of the directory has moved on from the one the listing was made at.
            assert_eq!(listing.stamp, Some(100));
            let left_alone_for = listing
                .left_alone_until
                .expect("left alone")
                .saturating_duration_since(Instant::now());
            assert!(left_alone_for > Duration::from_secs(3590));
        }
        let stale = siblings.ask(&open, &request, &CancelToken::new()).unwrap();
        assert_eq!(
            (stale.total, stale.version, vfs.scans()),
            (2600, first.version, 3)
        );
        // A caller that found a listed image gone is not put off.
        let asked = ImageSiblingWindowArgs {
            refresh: true,
            ..request.clone()
        };
        assert!(siblings.ask(&open, &asked, &closed).is_err());
        assert_eq!(vfs.scans(), 4);

        // Left alone no longer, it is scanned, and the change is seen.
        siblings
            .listing
            .lock()
            .unwrap()
            .as_mut()
            .expect("the listing is kept")
            .left_alone_until = Some(Instant::now());
        let fresh = siblings.ask(&open, &request, &CancelToken::new()).unwrap();
        assert_eq!((fresh.total, vfs.scans()), (2601, 5));
        assert!(siblings
            .listing
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|listing| listing.left_alone_until.is_none()));

        // A directory that can no longer be gone through leaves nothing known of it.
        *vfs.fail_scans.lock().unwrap() = true;
        assert!(siblings.ask(&open, &asked, &CancelToken::new()).is_err());
        assert!(siblings.listing.lock().unwrap().is_none());
    }

    #[test]
    fn the_time_a_listing_is_used_grows_with_the_time_its_scan_took() {
        let trust = Trust::default();
        assert_eq!(
            trust.after(Duration::from_millis(40)),
            Duration::from_secs(5)
        );
        assert_eq!(trust.after(Duration::from_secs(2)), Duration::from_secs(40));
        assert_eq!(trust.finish_within, Duration::from_millis(250));
        // A scan given up after a quarter of a second, of a directory that takes three
        // seconds to scan, is not tried again for a minute.
        let mut listing = Listing::new(
            ResourceUri::parse(DIR).unwrap(),
            None,
            Found::default(),
            Duration::from_secs(3),
        );
        listing.leave_alone(Duration::from_millis(250), trust);
        let left_alone_for = listing
            .left_alone_until
            .expect("left alone")
            .saturating_duration_since(Instant::now());
        assert!(
            left_alone_for > Duration::from_secs(59) && left_alone_for <= Duration::from_secs(60)
        );
    }

    /// A platform whose collation orders by the bytes of the lowercased text, reversed, and
    /// has no key for a text with `~` in it.
    struct ReversingHost;

    struct ReversingCollator;

    impl TextCollator for ReversingCollator {
        fn sort_key(&self, text: &str, out: &mut Vec<u8>) -> bool {
            if text.contains('~') {
                return false;
            }
            out.extend(text.to_lowercase().bytes().map(|byte| !byte));
            out.push(0xFF);
            true
        }
    }

    impl PlatformHost for ReversingHost {
        fn platform_kind(&self) -> PlatformKind {
            PlatformKind::Other("test".into())
        }
        fn form_factor(&self) -> FormFactor {
            FormFactor::Desktop
        }
        fn plugin_policy(&self) -> PluginPolicy {
            PluginPolicy::StaticBundled
        }
        fn device_id(&self) -> &str {
            "test"
        }
        fn app_data_dir_uri(&self) -> Result<ResourceUri, AppError> {
            ResourceUri::parse(DIR)
        }
        fn cache_dir_uri(&self) -> Result<ResourceUri, AppError> {
            ResourceUri::parse(DIR)
        }
        fn plugin_dir_uri(&self) -> Result<ResourceUri, AppError> {
            ResourceUri::parse(DIR)
        }
        fn log_dir_uri(&self) -> Result<ResourceUri, AppError> {
            ResourceUri::parse(DIR)
        }
        fn system_locale(&self) -> Option<String> {
            None
        }
        fn secure_store_get(&self, _key: &str) -> Result<Option<String>, AppError> {
            Ok(None)
        }
        fn secure_store_set(&self, _key: &str, _value: &str) -> Result<(), AppError> {
            Ok(())
        }
        fn register_platform_vfs_providers(&self) -> Vec<Box<dyn VfsProvider>> {
            Vec::new()
        }
        fn text_collator(&self, locale: &str) -> Option<Arc<dyn TextCollator>> {
            (locale == "en").then(|| Arc::new(ReversingCollator) as Arc<dyn TextCollator>)
        }
    }

    #[test]
    fn names_are_ordered_by_the_platform_or_all_of_them_the_built_in_way() {
        let files = |names: &[&str]| -> Vec<File> {
            names
                .iter()
                .map(|name| (name.to_string(), Some(1), Some(1)))
                .collect()
        };
        let order = |vfs: &Arc<FakeDir>, locale: &str| {
            let siblings = directory_with(
                vfs,
                CollationService::new(Some(Arc::new(ReversingHost))),
                PATIENT,
            );
            let mut request = args(ImageSiblingSort::SizeDesc, Some(0), 10);
            request.locale = Some(locale.into());
            let window = siblings
                .ask(&vfs.uri_of("b2.png"), &request, &CancelToken::new())
                .unwrap();
            let names: Vec<String> = names(&window).iter().map(|n| n.to_string()).collect();
            (names, window.collation)
        };

        let plain = FakeDir::new(files(&["b10.png", "A.png", "b2.png", "c.png"]), usize::MAX);
        // The platform has an order for this language, and it is used, whatever it is.
        assert_eq!(
            order(&plain, "en"),
            (
                vec![
                    "c.png".into(),
                    "b2.png".into(),
                    "b10.png".into(),
                    "A.png".into()
                ],
                CollationKind::Platform
            )
        );
        // It has none for that one.
        assert_eq!(
            order(&plain, "fr"),
            (
                vec![
                    "A.png".into(),
                    "b2.png".into(),
                    "b10.png".into(),
                    "c.png".into()
                ],
                CollationKind::Fallback
            )
        );

        // One name it has no key for: the others are not left in its order around it.
        let odd = FakeDir::new(
            files(&["b10.png", "A.png", "b2.png", "c.png", "b~.png"]),
            usize::MAX,
        );
        assert_eq!(
            order(&odd, "en"),
            (
                vec![
                    "A.png".into(),
                    "b2.png".into(),
                    "b10.png".into(),
                    "b~.png".into(),
                    "c.png".into()
                ],
                CollationKind::Fallback
            )
        );
    }
}
