pub mod shapes;
pub mod theme;

use self::shapes::{render_sp_tree, PlaceholderDefaults, SlideRenderCtx};
use self::theme::{resolve_bg, PptxTheme, SlideBackground};
use crate::archive::{
    normalize_ooxml_target, read_zip_bytes_prefix, read_zip_text_limited, sanitize_slide_html,
    validate_zip_archive, LazyMediaStore, MAX_TEXT_ENTRY_BYTES,
};
use crate::docx::escape_html_text;
use crate::docx::styles::attr_local;
use crate::{BoxedReadSeek, PptxSearchHit, PptxSearchResponse, PptxSlideContent, PptxSlideSummary};
use omniview_core::{AppError, CancelToken, ResourceHandle, TextChunk};
use roxmltree::Document;
use std::collections::{HashMap, VecDeque};
use std::io::BufReader;
use std::sync::{Arc, Mutex};
use zip::ZipArchive;

const MAX_CACHED_SLIDES: usize = 16;
const MAX_CACHED_SLIDE_BYTES: usize = 16 * 1024 * 1024;
const LOGICAL_CANVAS_W: f64 = 960.0;

fn estimate_slide_bytes(slide: &PptxSlideContent) -> usize {
    // Include String capacity / allocation overhead headroom.
    slide
        .html
        .len()
        .saturating_add(slide.title.len())
        .saturating_add(slide.notes.as_ref().map_or(0, String::len))
        .saturating_mul(5)
        .saturating_div(4)
        .saturating_add(512)
}

struct SlideCache {
    order: VecDeque<u32>,
    slides: HashMap<u32, (PptxSlideContent, usize)>,
    max_bytes: usize,
    total_bytes: usize,
}

impl SlideCache {
    fn new() -> Self {
        Self::with_max_bytes(MAX_CACHED_SLIDE_BYTES)
    }

    fn with_max_bytes(max_bytes: usize) -> Self {
        Self {
            order: VecDeque::new(),
            slides: HashMap::new(),
            max_bytes,
            total_bytes: 0,
        }
    }

    fn get(&mut self, idx: u32) -> Option<PptxSlideContent> {
        let slide = self.slides.get(&idx)?.0.clone();
        if let Some(pos) = self.order.iter().position(|&x| x == idx) {
            self.order.remove(pos);
        }
        self.order.push_back(idx);
        Some(slide)
    }

    fn insert(&mut self, idx: u32, slide: PptxSlideContent) {
        let bytes = estimate_slide_bytes(&slide);
        // Hard budget: a single slide larger than the whole cache is served
        // transiently, never resident.
        if bytes > self.max_bytes {
            return;
        }
        if let Some((_, prev_bytes)) = self.slides.remove(&idx) {
            self.total_bytes = self.total_bytes.saturating_sub(prev_bytes);
            if let Some(pos) = self.order.iter().position(|&x| x == idx) {
                self.order.remove(pos);
            }
        }
        while !self.slides.is_empty()
            && (self.slides.len() >= MAX_CACHED_SLIDES
                || self.total_bytes.saturating_add(bytes) > self.max_bytes)
        {
            if let Some(oldest) = self.order.pop_front() {
                if let Some((_, evicted_bytes)) = self.slides.remove(&oldest) {
                    self.total_bytes = self.total_bytes.saturating_sub(evicted_bytes);
                }
            } else {
                break;
            }
        }
        self.total_bytes = self.total_bytes.saturating_add(bytes);
        self.slides.insert(idx, (slide, bytes));
        self.order.push_back(idx);
    }

    fn clear(&mut self) {
        self.slides.clear();
        self.order.clear();
        self.total_bytes = 0;
    }
}

pub struct PptxDoc {
    resource: Arc<dyn ResourceHandle>,
    slide_paths: Vec<String>,
    pub summaries: Vec<PptxSlideSummary>,
    pub aspect_ratio: f64,
    pub canvas_width: f64,
    pub canvas_height: f64,
    slide_emu_w: f64,
    slide_emu_h: f64,
    theme: PptxTheme,
    pub has_complex_elements: bool,
    pub complex_element_reasons: Vec<String>,
    pub media: LazyMediaStore,
    cache: Mutex<SlideCache>,
    layout_cache: Mutex<HashMap<String, Arc<LayoutBundle>>>,
}

/// Parsed master/layout/theme bundle shared by slides using the same layout,
/// so get_slide does not re-read and re-parse them for every slide.
#[derive(Clone)]
struct LayoutBundle {
    master_xml: Option<Arc<str>>,
    layout_xml: Option<Arc<str>>,
    master_rels: HashMap<String, String>,
    layout_rels: HashMap<String, String>,
    placeholders: PlaceholderDefaults,
    theme: PptxTheme,
    inherited_bg: Option<(SlideBackground, HashMap<String, String>, &'static str)>,
    estimated_bytes: usize,
}

impl PptxDoc {
    pub fn open(resource: Arc<dyn ResourceHandle>) -> Result<Self, AppError> {
        let reader = resource.open_seekable_reader()?;
        let mut archive = ZipArchive::new(BufReader::new(BoxedReadSeek(reader)))
            .map_err(|_| AppError::corrupted_document("invalid pptx zip archive"))?;
        let validation = validate_zip_archive(&mut archive)?;

        let pres_xml =
            read_zip_text_limited(&mut archive, "ppt/presentation.xml", MAX_TEXT_ENTRY_BYTES)?;
        let pres_doc = Document::parse(&pres_xml)
            .map_err(|_| AppError::corrupted_document("malformed ppt/presentation.xml"))?;

        let (slide_emu_w, slide_emu_h) = parse_slide_emu_size(&pres_doc);
        let aspect_ratio = slide_emu_w / slide_emu_h;
        let canvas_width = LOGICAL_CANVAS_W;
        let canvas_height = (LOGICAL_CANVAS_W / aspect_ratio).round().max(240.0);
        let theme = PptxTheme::load(&mut archive);
        let pres_rels = read_rels_for(&mut archive, "ppt/_rels/presentation.xml.rels", "ppt");

        let mut slide_paths: Vec<String> = Vec::new();
        for sld_id in pres_doc
            .descendants()
            .filter(|n| n.is_element() && n.tag_name().name() == "sldId")
        {
            if let Some(r_id) = sld_id
                .attributes()
                .find(|a| a.name() == "id")
                .map(|a| a.value())
            {
                let rid_attr = sld_id
                    .attributes()
                    .find(|a| a.name() == "id" && pres_rels.contains_key(a.value()))
                    .map(|a| a.value())
                    .unwrap_or(r_id);
                if let Some(target) = pres_rels.get(rid_attr) {
                    slide_paths.push(target.clone());
                }
            }
        }

        if slide_paths.is_empty() {
            let mut names: Vec<String> = Vec::new();
            for i in 0..archive.len() {
                if let Ok(entry) = archive.by_index(i) {
                    let n = entry.name().to_string();
                    if n.starts_with("ppt/slides/slide") && n.ends_with(".xml") {
                        names.push(n);
                    }
                }
            }
            names.sort();
            slide_paths = names;
        }

        if slide_paths.is_empty() {
            return Err(AppError::corrupted_document("pptx has no slides"));
        }

        // PPT-01: keep first-screen open fast by scanning only slide 0's prefix.
        // Remaining slide titles are populated asynchronously via `scan_titles`
        // after Slide 1 is presented. Central-directory checks below require zero
        // decompression and preserve complex-element notices immediately.
        const TITLE_SCAN_PREFIX_BYTES: u64 = 256 * 1024;
        let mut summaries = Vec::with_capacity(slide_paths.len());
        let mut complex_reasons: std::collections::BTreeSet<String> =
            validation.complex_reasons.into_iter().collect();
        for (idx, slide_path) in slide_paths.iter().enumerate() {
            let mut title = String::new();
            if idx == 0 {
                if let Ok(prefix) =
                    read_zip_bytes_prefix(&mut archive, slide_path, TITLE_SCAN_PREFIX_BYTES)
                {
                    let text = String::from_utf8_lossy(&prefix);
                    if text.contains(":chart") {
                        complex_reasons.insert("charts".to_string());
                    }
                    if text.contains("<dgm:") {
                        complex_reasons.insert("smartart".to_string());
                    }
                    if text.contains("oleObj") {
                        complex_reasons.insert("ole_objects".to_string());
                    }
                    if text.contains("AlternateContent") {
                        complex_reasons.insert("text_boxes".to_string());
                    }
                    title = extract_quick_slide_title(&text).unwrap_or_default();
                }
            }
            summaries.push(PptxSlideSummary {
                slide_index: idx as u32,
                title,
            });
        }
        for i in 0..archive.len() {
            if let Ok(entry) = archive.by_index(i) {
                let name = entry.name();
                if name.starts_with("ppt/charts/") {
                    complex_reasons.insert("charts".to_string());
                } else if name.starts_with("ppt/comments/") {
                    complex_reasons.insert("comments".to_string());
                } else if name.starts_with("ppt/diagrams/") {
                    complex_reasons.insert("smartart".to_string());
                } else if name.starts_with("ppt/embeddings/") {
                    complex_reasons.insert("ole_objects".to_string());
                }
            }
        }
        let complex_element_reasons: Vec<String> = complex_reasons.into_iter().collect();
        let has_complex_elements = !complex_element_reasons.is_empty();

        let media = LazyMediaStore::new(Arc::clone(&resource), HashMap::new());
        Ok(Self {
            resource,
            slide_paths,
            summaries,
            aspect_ratio,
            canvas_width,
            canvas_height,
            slide_emu_w,
            slide_emu_h,
            theme,
            has_complex_elements,
            complex_element_reasons,
            media,
            cache: Mutex::new(SlideCache::new()),
            layout_cache: Mutex::new(HashMap::new()),
        })
    }

    pub fn slide_count(&self) -> u32 {
        self.slide_paths.len() as u32
    }

    pub fn get_slide(&self, slide_index: u32) -> Result<PptxSlideContent, AppError> {
        {
            let mut guard = self.cache.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(hit) = guard.get(slide_index) {
                return Ok(hit);
            }
        }

        let slide_path = self
            .slide_paths
            .get(slide_index as usize)
            .ok_or_else(|| AppError::internal(format!("slide {slide_index} out of bounds")))?;

        let reader = self.resource.open_seekable_reader()?;
        let mut archive = ZipArchive::new(BufReader::new(BoxedReadSeek(reader)))
            .map_err(|_| AppError::corrupted_document("invalid pptx zip archive"))?;
        // Re-validate on reopen: the file may have changed since open.
        validate_zip_archive(&mut archive)?;

        let slide_xml = read_zip_text_limited(&mut archive, slide_path, MAX_TEXT_ENTRY_BYTES)?;
        let slide_doc = Document::parse(&slide_xml)
            .map_err(|_| AppError::corrupted_document("malformed slide xml"))?;

        let slide_rels_path = rels_path_for_part(slide_path);
        let slide_dir = slide_path
            .rsplit_once('/')
            .map(|(d, _)| d)
            .unwrap_or("ppt/slides");
        let slide_rels = read_rels_for_all(&mut archive, &slide_rels_path, slide_dir);

        // Load layout + master placeholders, color maps, theme overrides &
        // background inheritance, cached per layout across slides.
        let bundle = match slide_rels
            .iter()
            .find(|(_, target)| target.contains("slideLayouts/"))
            .map(|(_, target)| target.clone())
        {
            Some(layout_path) => {
                let cached = self
                    .layout_cache
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .get(&layout_path)
                    .cloned();
                match cached {
                    Some(bundle) => bundle,
                    None => {
                        let bundle = Arc::new(self.load_layout_bundle(&mut archive, &layout_path));
                        // Bounded cache: at most 8 layouts / 8 MiB resident.
                        let mut guard = self.layout_cache.lock().unwrap_or_else(|p| p.into_inner());
                        let total: usize = guard.values().map(|b| b.estimated_bytes).sum();
                        if guard.len() < 8
                            && total.saturating_add(bundle.estimated_bytes) <= 8 * 1024 * 1024
                        {
                            guard.insert(layout_path, Arc::clone(&bundle));
                        }
                        bundle
                    }
                }
            }
            None => Arc::new(LayoutBundle {
                master_xml: None,
                layout_xml: None,
                master_rels: HashMap::new(),
                layout_rels: HashMap::new(),
                placeholders: PlaceholderDefaults::default(),
                theme: self.theme.clone(),
                inherited_bg: None,
                estimated_bytes: 0,
            }),
        };
        let placeholders = bundle.placeholders.clone();
        let mut effective_theme = bundle.theme.clone();
        let master_xml_opt = bundle.master_xml.clone();
        let master_rels = bundle.master_rels.clone();
        let layout_xml_opt = bundle.layout_xml.clone();
        let layout_rels = bundle.layout_rels.clone();
        let inherited_bg = bundle.inherited_bg.clone();

        effective_theme = effective_theme.with_clr_map(&slide_doc);
        let slide_bg = resolve_bg(&slide_doc, &effective_theme)
            .map(|bg| (bg, slide_rels.clone(), "slidebg"))
            .or(inherited_bg);

        let notes = slide_rels
            .iter()
            .find(|(_, target)| target.contains("notesSlides/"))
            .and_then(|(_, target)| {
                read_zip_text_limited(&mut archive, target, MAX_TEXT_ENTRY_BYTES).ok()
            })
            .and_then(|xml| extract_notes_text(&xml));

        let mut used_media = HashMap::new();
        let mut title_candidate = String::new();
        let mut inner_html = String::new();

        if let Some((bg_spec, bg_rels, bg_prefix)) = slide_bg {
            match bg_spec {
                SlideBackground::Css(bg_css) => {
                    inner_html.push_str(&format!(
                        "<div class=\"ov-slide-bg\" style=\"position:absolute;left:0;top:0;width:{:.1}px;height:{:.1}px;background:{bg_css}\"></div>",
                        self.canvas_width, self.canvas_height
                    ));
                }
                SlideBackground::ImageRel(embed_id) => {
                    if let Some(target) = bg_rels.get(&embed_id) {
                        if !target.starts_with("http://") && !target.starts_with("https://") {
                            let media_id = format!("{bg_prefix}_{slide_index}_{embed_id}");
                            used_media.insert(media_id.clone(), target.clone());
                            inner_html.push_str(&format!(
                                "<img class=\"ov-slide-bg\" data-ov-media=\"{}\" alt=\"\" style=\"position:absolute;left:0;top:0;width:{:.1}px;height:{:.1}px;object-fit:cover;pointer-events:none\"/>",
                                escape_html_text(&media_id),
                                self.canvas_width,
                                self.canvas_height
                            ));
                        }
                    }
                }
            }
        }

        let slide_hides_master = slide_doc
            .root_element()
            .attribute("showMasterSp")
            .is_some_and(|v| v == "0" || v == "false");

        if !slide_hides_master {
            if let Some(ref master_xml) = master_xml_opt {
                if let Ok(master_doc) = Document::parse(master_xml) {
                    if let Some(sp_tree) = master_doc
                        .descendants()
                        .find(|n| n.is_element() && n.tag_name().name() == "spTree")
                    {
                        let mut dummy_title = String::new();
                        let mut ctx = SlideRenderCtx {
                            slide_index,
                            slide_emu_w: self.slide_emu_w,
                            slide_emu_h: self.slide_emu_h,
                            canvas_w: self.canvas_width,
                            canvas_h: self.canvas_height,
                            rels: &master_rels,
                            theme: &effective_theme,
                            placeholders: &placeholders,
                            used_media: &mut used_media,
                            title_out: &mut dummy_title,
                            skip_placeholders: true,
                            media_prefix: "master",
                        };
                        render_sp_tree(sp_tree, &mut ctx, None, &mut inner_html);
                    }
                }
            }
            if let Some(ref layout_xml) = layout_xml_opt {
                if let Ok(layout_doc) = Document::parse(layout_xml) {
                    let layout_hides_master = layout_doc
                        .root_element()
                        .attribute("showMasterSp")
                        .is_some_and(|v| v == "0" || v == "false");
                    if !layout_hides_master {
                        if let Some(sp_tree) = layout_doc
                            .descendants()
                            .find(|n| n.is_element() && n.tag_name().name() == "spTree")
                        {
                            let mut dummy_title = String::new();
                            let mut ctx = SlideRenderCtx {
                                slide_index,
                                slide_emu_w: self.slide_emu_w,
                                slide_emu_h: self.slide_emu_h,
                                canvas_w: self.canvas_width,
                                canvas_h: self.canvas_height,
                                rels: &layout_rels,
                                theme: &effective_theme,
                                placeholders: &placeholders,
                                used_media: &mut used_media,
                                title_out: &mut dummy_title,
                                skip_placeholders: true,
                                media_prefix: "layout",
                            };
                            render_sp_tree(sp_tree, &mut ctx, None, &mut inner_html);
                        }
                    }
                }
            }
        }

        if let Some(sp_tree) = slide_doc
            .descendants()
            .find(|n| n.is_element() && n.tag_name().name() == "spTree")
        {
            let mut ctx = SlideRenderCtx {
                slide_index,
                slide_emu_w: self.slide_emu_w,
                slide_emu_h: self.slide_emu_h,
                canvas_w: self.canvas_width,
                canvas_h: self.canvas_height,
                rels: &slide_rels,
                theme: &effective_theme,
                placeholders: &placeholders,
                used_media: &mut used_media,
                title_out: &mut title_candidate,
                skip_placeholders: false,
                media_prefix: "slide",
            };
            render_sp_tree(sp_tree, &mut ctx, None, &mut inner_html);
        }

        self.media.register_media_paths(used_media);

        let final_title = if !title_candidate.trim().is_empty() {
            title_candidate.trim().to_string()
        } else {
            self.summaries
                .get(slide_index as usize)
                .map(|s| s.title.clone())
                .unwrap_or_default()
        };

        let slide = PptxSlideContent {
            slide_index,
            title: final_title,
            html: sanitize_slide_html(&inner_html),
            aspect_ratio: self.aspect_ratio,
            canvas_width: self.canvas_width,
            canvas_height: self.canvas_height,
            notes,
        };

        let mut guard = self.cache.lock().unwrap_or_else(|p| p.into_inner());
        guard.insert(slide_index, slide.clone());
        Ok(slide)
    }

    fn load_layout_bundle<R: std::io::Read + std::io::Seek>(
        &self,
        archive: &mut ZipArchive<R>,
        layout_path: &str,
    ) -> LayoutBundle {
        let mut placeholders = PlaceholderDefaults::default();
        let mut effective_theme = self.theme.clone();
        let mut master_xml_opt: Option<Arc<str>> = None;
        let mut master_rels: HashMap<String, String> = HashMap::new();
        let mut layout_xml_opt: Option<Arc<str>> = None;
        let mut inherited_bg: Option<(SlideBackground, HashMap<String, String>, &'static str)> =
            None;

        let layout_dir = layout_path
            .rsplit_once('/')
            .map(|(d, _)| d)
            .unwrap_or("ppt/slideLayouts");
        let layout_rels = read_rels_for_all(archive, &rels_path_for_part(layout_path), layout_dir);

        if let Some(master_path) = layout_rels
            .iter()
            .find(|(_, target)| target.contains("slideMasters/"))
            .map(|(_, target)| target.clone())
        {
            let master_dir = master_path
                .rsplit_once('/')
                .map(|(d, _)| d)
                .unwrap_or("ppt/slideMasters");
            master_rels = read_rels_for_all(archive, &rels_path_for_part(&master_path), master_dir);
            if let Some(theme_path) = master_rels
                .values()
                .find(|t| t.contains("theme/theme") && t.ends_with(".xml"))
                .cloned()
            {
                let master_theme = PptxTheme::load_path(archive, &theme_path);
                if !master_theme.canonical_colors.is_empty() {
                    effective_theme = master_theme;
                }
            }
            if let Ok(master_xml) =
                read_zip_text_limited(archive, &master_path, MAX_TEXT_ENTRY_BYTES)
            {
                if let Ok(master_doc) = Document::parse(&master_xml) {
                    effective_theme = effective_theme.with_clr_map(&master_doc);
                    placeholders.collect_from(
                        &master_doc,
                        self.slide_emu_w,
                        self.slide_emu_h,
                        self.canvas_width,
                        self.canvas_height,
                    );
                    if let Some(m_bg) = resolve_bg(&master_doc, &effective_theme) {
                        inherited_bg = Some((m_bg, master_rels.clone(), "masterbg"));
                    }
                }
                master_xml_opt = Some(Arc::from(master_xml.as_str()));
            }
        }

        if let Ok(layout_xml) = read_zip_text_limited(archive, layout_path, MAX_TEXT_ENTRY_BYTES) {
            if let Ok(layout_doc) = Document::parse(&layout_xml) {
                effective_theme = effective_theme.with_clr_map(&layout_doc);
                placeholders.collect_from(
                    &layout_doc,
                    self.slide_emu_w,
                    self.slide_emu_h,
                    self.canvas_width,
                    self.canvas_height,
                );
                if let Some(l_bg) = resolve_bg(&layout_doc, &effective_theme) {
                    inherited_bg = Some((l_bg, layout_rels.clone(), "layoutbg"));
                }
            }
            layout_xml_opt = Some(Arc::from(layout_xml.as_str()));
        }

        let estimated_bytes = master_xml_opt
            .as_ref()
            .map_or(0, |x| x.len())
            .saturating_add(layout_xml_opt.as_ref().map_or(0, |x| x.len()))
            .saturating_add(effective_theme.raw_xml.len())
            .saturating_add(4096);
        LayoutBundle {
            master_xml: master_xml_opt,
            layout_xml: layout_xml_opt,
            master_rels,
            layout_rels,
            placeholders,
            theme: effective_theme,
            inherited_bg,
            estimated_bytes,
        }
    }

    pub fn search_pptx(
        &self,
        query: &str,
        case_sensitive: bool,
        max_hits: usize,
        cancel: &CancelToken,
    ) -> Result<PptxSearchResponse, AppError> {
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return Ok(PptxSearchResponse {
                hits: Vec::new(),
                total_hits: 0,
                truncated: false,
            });
        }
        let needle = if case_sensitive {
            trimmed.to_string()
        } else {
            trimmed.to_lowercase()
        };
        let cap = max_hits.clamp(1, 500);

        let reader = self.resource.open_seekable_reader()?;
        let mut archive = ZipArchive::new(BufReader::new(BoxedReadSeek(reader)))
            .map_err(|_| AppError::corrupted_document("invalid pptx zip archive"))?;
        validate_zip_archive(&mut archive)?;

        let mut hits = Vec::new();
        let mut total_hits: u32 = 0;
        let mut truncated = false;

        for (idx, path) in self.slide_paths.iter().enumerate() {
            if cancel.is_cancelled() {
                return Err(AppError::internal("pptx search cancelled"));
            }
            let Ok(xml) = read_zip_text_limited(&mut archive, path, MAX_TEXT_ENTRY_BYTES) else {
                // Oversized/malformed slide: surface as truncated results
                // instead of silently pretending it was searched.
                truncated = true;
                continue;
            };
            let plain = extract_all_slide_text(&xml);
            if let Some((start, end)) = find_on_slide(&plain, &needle, case_sensitive) {
                total_hits = total_hits.saturating_add(1);
                if hits.len() < cap {
                    let snippet = build_snippet(&plain, start, end - start);
                    let title = self
                        .summaries
                        .get(idx)
                        .map(|s| s.title.clone())
                        .filter(|t| !t.is_empty())
                        .unwrap_or_else(|| extract_quick_slide_title(&xml).unwrap_or_default());
                    hits.push(PptxSearchHit {
                        slide_index: idx as u32,
                        title,
                        snippet,
                    });
                } else {
                    truncated = true;
                }
            }
        }

        Ok(PptxSearchResponse {
            hits,
            total_hits,
            truncated,
        })
    }

    pub fn extract_text_stream(
        &self,
        sink: &mut dyn FnMut(TextChunk) -> Result<(), AppError>,
    ) -> Result<(), AppError> {
        let reader = self.resource.open_seekable_reader()?;
        let mut archive = ZipArchive::new(BufReader::new(BoxedReadSeek(reader)))
            .map_err(|_| AppError::corrupted_document("invalid pptx zip archive"))?;
        validate_zip_archive(&mut archive)?;

        let mut byte_offset = 0u64;
        for (idx, path) in self.slide_paths.iter().enumerate() {
            let Ok(xml) = read_zip_text_limited(&mut archive, path, MAX_TEXT_ENTRY_BYTES) else {
                continue;
            };
            let mut text = extract_all_slide_text(&xml);
            let slide_rels =
                read_rels_for_all(&mut archive, &rels_path_for_part(path), "ppt/slides");
            if let Some(notes) = slide_rels
                .iter()
                .find(|(_, target)| target.contains("notesSlides/"))
                .and_then(|(_, target)| {
                    read_zip_text_limited(&mut archive, target, MAX_TEXT_ENTRY_BYTES).ok()
                })
                .and_then(|notes_xml| extract_notes_text(notes_xml.as_str()))
            {
                if !notes.is_empty() {
                    if !text.is_empty() {
                        text.push('\n');
                    }
                    text.push_str(&notes);
                }
            }
            let trimmed = text.trim();
            if !trimmed.is_empty() {
                let mut chunk = trimmed.to_string();
                if idx + 1 < self.slide_paths.len() {
                    chunk.push('\n');
                }
                let len = chunk.len() as u64;
                sink(TextChunk {
                    text: chunk,
                    byte_offset,
                })?;
                byte_offset += len;
            }
        }
        Ok(())
    }

    /// Bounded background scan of slide titles (`PPT-01`). Reads only a prefix per slide
    /// and honors `cancel` between slides so rapid navigation or tab close stops immediately.
    pub fn scan_titles(
        &self,
        start_slide: u32,
        max_slides: u32,
        cancel: &CancelToken,
    ) -> Result<crate::PptxTitleScanResponse, AppError> {
        const TITLE_SCAN_MAX_SLIDES: usize = 200;
        const TITLE_SCAN_PREFIX_BYTES: u64 = 256 * 1024;
        const TITLE_SCAN_TOTAL_BYTES: u64 = 8 * 1024 * 1024;

        let total = self.slide_paths.len();
        let start = (start_slide as usize).min(total);
        if start >= total || max_slides == 0 || start >= TITLE_SCAN_MAX_SLIDES {
            return Ok(crate::PptxTitleScanResponse {
                summaries: Vec::new(),
                next_slide: None,
                truncated: start >= TITLE_SCAN_MAX_SLIDES && start < total,
                complex_element_reasons: Vec::new(),
            });
        }
        let batch_end = start
            .saturating_add(max_slides as usize)
            .min(total)
            .min(TITLE_SCAN_MAX_SLIDES);

        let reader = self.resource.open_seekable_reader()?;
        let mut archive = ZipArchive::new(BufReader::new(BoxedReadSeek(reader)))
            .map_err(|_| AppError::corrupted_document("invalid pptx zip archive"))?;

        let mut summaries = Vec::with_capacity(batch_end - start);
        let mut complex_reasons = std::collections::BTreeSet::new();
        let mut scanned_bytes: u64 = 0;
        let mut idx = start;
        let mut truncated = false;
        while idx < batch_end {
            if cancel.is_cancelled() {
                return Err(AppError::internal("pptx title scan cancelled"));
            }
            if scanned_bytes >= TITLE_SCAN_TOTAL_BYTES {
                truncated = true;
                break;
            }
            let title = if let Ok(prefix) = read_zip_bytes_prefix(
                &mut archive,
                &self.slide_paths[idx],
                TITLE_SCAN_PREFIX_BYTES,
            ) {
                scanned_bytes = scanned_bytes.saturating_add(prefix.len() as u64);
                let text = String::from_utf8_lossy(&prefix);
                if text.contains(":chart") {
                    complex_reasons.insert("charts".to_string());
                }
                if text.contains("<dgm:") {
                    complex_reasons.insert("smartart".to_string());
                }
                if text.contains("oleObj") {
                    complex_reasons.insert("ole_objects".to_string());
                }
                if text.contains("AlternateContent") {
                    complex_reasons.insert("text_boxes".to_string());
                }
                extract_quick_slide_title(&text).unwrap_or_default()
            } else {
                String::new()
            };
            summaries.push(PptxSlideSummary {
                slide_index: idx as u32,
                title,
            });
            idx += 1;
        }
        if idx >= TITLE_SCAN_MAX_SLIDES && idx < total {
            truncated = true;
        }
        let next_slide = if !truncated && idx < total {
            Some(idx as u32)
        } else {
            None
        };
        Ok(crate::PptxTitleScanResponse {
            summaries,
            next_slide,
            truncated,
            complex_element_reasons: complex_reasons.into_iter().collect(),
        })
    }

    pub fn trim_caches(&self) {
        self.cache.lock().unwrap_or_else(|p| p.into_inner()).clear();
        self.layout_cache
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
        self.media.trim_caches();
    }
}

fn parse_slide_emu_size(pres_doc: &Document<'_>) -> (f64, f64) {
    if let Some(sz) = pres_doc
        .descendants()
        .find(|n| n.is_element() && n.tag_name().name() == "sldSz")
    {
        let cx = sz.attribute("cx").and_then(|v| v.parse::<f64>().ok());
        let cy = sz.attribute("cy").and_then(|v| v.parse::<f64>().ok());
        if let (Some(w), Some(h)) = (cx, cy) {
            if w > 0.0 && h > 0.0 {
                return (w, h);
            }
        }
    }
    (12_192_000.0, 6_858_000.0)
}

/// Extract a slide title from a (possibly truncated) XML prefix without
/// building a DOM: prefer text after a title placeholder, else first text run.
fn extract_quick_slide_title(slide_xml_prefix: &str) -> Option<String> {
    fn first_text_run(xml: &str, from: usize) -> Option<String> {
        let rest = &xml[from.min(xml.len())..];
        // Find `<a:t>` / `<t>` style text elements (any namespace prefix).
        let mut search = rest;
        loop {
            let lt = search.find('<')?;
            let after = &search[lt + 1..];
            let gt = after.find('>')?;
            let tag = &after[..gt];
            let local = tag.rsplit(':').next().unwrap_or(tag).trim();
            if local == "t" {
                let content_start = lt + 1 + gt + 1;
                let content = &search[content_start..];
                let end = content.find('<')?;
                let decoded = decode_xml_entities(&content[..end]);
                let trimmed = decoded.trim();
                if !trimmed.is_empty() {
                    return Some(trimmed.chars().take(200).collect());
                }
                search = &search[content_start + end..];
            } else {
                search = &search[lt + 1 + gt + 1..];
            }
        }
    }
    for marker in [
        "type=\"title\"",
        "type=\"ctrTitle\"",
        "type='title'",
        "type='ctrTitle'",
    ] {
        if let Some(pos) = slide_xml_prefix.find(marker) {
            if let Some(title) = first_text_run(slide_xml_prefix, pos) {
                return Some(title);
            }
        }
    }
    // No title placeholder: empty title; the UI shows a localized counter
    // instead of body text masquerading as a title.
    None
}

fn decode_xml_entities(input: &str) -> String {
    if !input.contains('&') {
        return input.to_string();
    }
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let after = &rest[amp + 1..];
        let Some(semi) = after.find(';') else {
            out.push('&');
            rest = after;
            continue;
        };
        let entity = &after[..semi];
        match entity {
            "amp" => out.push('&'),
            "lt" => out.push('<'),
            "gt" => out.push('>'),
            "quot" => out.push('"'),
            "apos" => out.push('\''),
            _ => {
                let code = entity
                    .strip_prefix("#x")
                    .and_then(|h| u32::from_str_radix(h, 16).ok())
                    .or_else(|| entity.strip_prefix('#').and_then(|d| d.parse::<u32>().ok()));
                match code.and_then(char::from_u32) {
                    Some(c) => out.push(c),
                    None => {
                        out.push('&');
                        out.push_str(entity);
                        out.push(';');
                    }
                }
            }
        }
        rest = &after[semi + 1..];
    }
    out.push_str(rest);
    out
}

fn extract_all_slide_text(xml: &str) -> String {
    let Ok(doc) = Document::parse(xml) else {
        return String::new();
    };
    let mut parts = Vec::new();
    for t in doc
        .descendants()
        .filter(|n| n.is_element() && n.tag_name().name() == "t")
    {
        if let Some(s) = t.text() {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                parts.push(trimmed);
            }
        }
    }
    parts.join(" ")
}

fn extract_notes_text(xml: &str) -> Option<String> {
    let doc = Document::parse(xml).ok()?;
    let mut lines = Vec::new();
    for sp in doc
        .descendants()
        .filter(|n| n.is_element() && n.tag_name().name() == "sp")
    {
        // Skip slide number placeholder in notes
        let is_sld_num = sp.descendants().any(|n| {
            n.is_element() && n.tag_name().name() == "ph" && attr_local(n, "type") == Some("sldNum")
        });
        if is_sld_num {
            continue;
        }
        for p in sp
            .descendants()
            .filter(|n| n.is_element() && n.tag_name().name() == "p")
        {
            let mut line = String::new();
            for t in p
                .descendants()
                .filter(|n| n.is_element() && n.tag_name().name() == "t")
            {
                if let Some(s) = t.text() {
                    line.push_str(s);
                }
            }
            if !line.trim().is_empty() {
                lines.push(line.trim().to_string());
            }
        }
    }
    if lines.is_empty() {
        None
    } else {
        Some(lines.join("\n"))
    }
}

/// Byte range in `plain` of the first match of `needle`. Without case sensitivity `needle` must
/// already be lowercased; the match is found in `plain.to_lowercase()` and mapped back to `plain`.
fn find_on_slide(plain: &str, needle: &str, case_sensitive: bool) -> Option<(usize, usize)> {
    if case_sensitive {
        let pos = plain.find(needle)?;
        return Some((pos, pos + needle.len()));
    }
    let pos = plain.to_lowercase().find(needle)?;
    Some(lowercase_range_to_original(plain, pos, pos + needle.len()))
}

/// Maps a byte range in `plain.to_lowercase()` back to the matching byte range in `plain`.
///
/// Lowercasing can change a character's UTF-8 length (`ẞ` 3 → `ß` 2 bytes, the Kelvin sign
/// 3 → `k` 1 byte, `İ` 2 → `i̇` 3 bytes), so an offset found in the lowercased text cannot slice
/// the original. `str::to_lowercase` lowercases character by character except for the contextual
/// final sigma, whose two forms are both two bytes, so per-character lengths give its exact
/// layout. A range that starts or ends inside one character's expansion widens to that character.
fn lowercase_range_to_original(
    plain: &str,
    folded_start: usize,
    folded_end: usize,
) -> (usize, usize) {
    let mut folded = 0usize;
    let mut start = None;
    for (idx, ch) in plain.char_indices() {
        let next = folded + ch.to_lowercase().map(char::len_utf8).sum::<usize>();
        if start.is_none() && folded_start < next {
            start = Some(idx);
        }
        if folded_end <= next {
            return (start.unwrap_or(idx), idx + ch.len_utf8());
        }
        folded = next;
    }
    (start.unwrap_or(plain.len()), plain.len())
}

fn build_snippet(hay: &str, byte_pos: usize, match_len: usize) -> String {
    let start = hay
        .char_indices()
        .take_while(|(idx, _)| *idx <= byte_pos.saturating_sub(24))
        .last()
        .map(|(idx, _)| idx)
        .unwrap_or(0);
    let end = hay
        .char_indices()
        .find(|(idx, _)| *idx >= (byte_pos + match_len + 36).min(hay.len()))
        .map(|(idx, _)| idx)
        .unwrap_or(hay.len());
    let slice = hay[start..end].trim();
    if start > 0 {
        format!("…{slice}")
    } else {
        slice.to_string()
    }
}

fn rels_path_for_part(part_path: &str) -> String {
    match part_path.rsplit_once('/') {
        Some((dir, file)) => format!("{dir}/_rels/{file}.rels"),
        None => format!("_rels/{part_path}.rels"),
    }
}

fn read_rels_for<R: std::io::Read + std::io::Seek>(
    archive: &mut ZipArchive<R>,
    rels_path: &str,
    base_dir: &str,
) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let Ok(xml) = read_zip_text_limited(archive, rels_path, MAX_TEXT_ENTRY_BYTES) else {
        return map;
    };
    let Ok(doc) = Document::parse(&xml) else {
        return map;
    };
    for node in doc
        .descendants()
        .filter(|n| n.is_element() && n.tag_name().name() == "Relationship")
    {
        if let (Some(id), Some(target)) = (node.attribute("Id"), node.attribute("Target")) {
            let mode = node.attribute("TargetMode").unwrap_or("");
            if !mode.eq_ignore_ascii_case("External") {
                if let Some(resolved) = normalize_ooxml_target(base_dir, target) {
                    map.insert(id.to_string(), resolved);
                }
            }
        }
    }
    map
}

fn read_rels_for_all<R: std::io::Read + std::io::Seek>(
    archive: &mut ZipArchive<R>,
    rels_path: &str,
    base_dir: &str,
) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let Ok(xml) = read_zip_text_limited(archive, rels_path, MAX_TEXT_ENTRY_BYTES) else {
        return map;
    };
    let Ok(doc) = Document::parse(&xml) else {
        return map;
    };
    for node in doc
        .descendants()
        .filter(|n| n.is_element() && n.tag_name().name() == "Relationship")
    {
        if let (Some(id), Some(target)) = (node.attribute("Id"), node.attribute("Target")) {
            let mode = node.attribute("TargetMode").unwrap_or("");
            if mode.eq_ignore_ascii_case("External") {
                map.insert(id.to_string(), target.to_string());
            } else if let Some(resolved) = normalize_ooxml_target(base_dir, target) {
                map.insert(id.to_string(), resolved);
            }
        }
    }
    map
}

#[cfg(test)]
mod tests {
    use super::*;
    use omniview_core::{ReadSeek, ResourceUri};
    use std::io::{Cursor, Read, Write};
    use std::path::Path;

    struct MemHandle {
        uri: ResourceUri,
        bytes: Vec<u8>,
    }

    impl ResourceHandle for MemHandle {
        fn uri(&self) -> &ResourceUri {
            &self.uri
        }
        fn try_local_path(&self) -> Option<&Path> {
            None
        }
        fn size_bytes(&self) -> Option<u64> {
            Some(self.bytes.len() as u64)
        }
        fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
            Ok(Box::new(Cursor::new(self.bytes.clone())))
        }
        fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
            Ok(Box::new(Cursor::new(self.bytes.clone())))
        }
    }

    #[test]
    fn renders_positioned_canvas_shapes_tables_notes_and_searches_lazily() {
        let entries: &[(&str, &[u8])] = &[
            (
                "ppt/presentation.xml",
                br#"<?xml version="1.0" encoding="UTF-8"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst>
  <p:sldSz cx="12192000" cy="6858000"/>
</p:presentation>"#,
            ),
            (
                "ppt/_rels/presentation.xml.rels",
                br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
</Relationships>"#,
            ),
            (
                "ppt/theme/theme1.xml",
                br#"<?xml version="1.0" encoding="UTF-8"?>
<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <a:themeElements><a:clrScheme name="Office">
    <a:dk1><a:srgbClr val="111827"/></a:dk1>
    <a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
    <a:accent1><a:srgbClr val="2563EB"/></a:accent1>
  </a:clrScheme></a:themeElements>
</a:theme>"#,
            ),
            (
                "ppt/slides/_rels/slide1.xml.rels",
                br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdNotes" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/>
</Relationships>"#,
            ),
            (
                "ppt/notesSlides/notesSlide1.xml",
                br#"<?xml version="1.0" encoding="UTF-8"?>
<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Speaker talking point</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld>
</p:notes>"#,
            ),
            (
                "ppt/slides/slide1.xml",
                br#"<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld>
    <p:bg><p:bgPr><a:solidFill><a:srgbClr val="F8FAFC"/></a:solidFill></p:bgPr></p:bg>
    <p:spTree>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
        <p:spPr>
          <a:xfrm><a:off x="609600" y="342900"/><a:ext cx="9144000" cy="914400"/></a:xfrm>
          <a:prstGeom prst="roundRect"/>
          <a:solidFill><a:schemeClr val="accent1"/></a:solidFill>
        </p:spPr>
        <p:txBody><a:p><a:r><a:rPr sz="2400" b="1"/><a:t>Canvas Title</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:graphicFrame>
        <p:xfrm><a:off x="609600" y="1800000"/><a:ext cx="6000000" cy="1800000"/></p:xfrm>
        <a:graphic><a:graphicData><a:tbl>
          <a:tr><a:tc><a:txBody><a:p><a:r><a:t>MetricCell</a:t></a:r></a:p></a:txBody></a:tc></a:tr>
        </a:tbl></a:graphicData></a:graphic>
      </p:graphicFrame>
    </p:spTree>
  </p:cSld>
</p:sld>"#,
            ),
        ];

        let mut cursor = Cursor::new(Vec::new());
        {
            let mut zw = zip::ZipWriter::new(&mut cursor);
            let opts = zip::write::SimpleFileOptions::default();
            for (name, data) in entries {
                zw.start_file(*name, opts).expect("start");
                zw.write_all(data).expect("write");
            }
            zw.finish().expect("finish");
        }
        let handle: Arc<dyn ResourceHandle> = Arc::new(MemHandle {
            uri: ResourceUri::parse("file:///D:/offices/canvas.pptx").expect("uri"),
            bytes: cursor.into_inner(),
        });

        let doc = PptxDoc::open(handle).expect("open pptx");
        assert_eq!(doc.slide_count(), 1);
        assert_eq!(doc.summaries[0].title, "Canvas Title");

        let slide = doc.get_slide(0).expect("slide 0");
        assert_eq!(slide.canvas_width, 960.0);
        assert_eq!(slide.notes.as_deref(), Some("Speaker talking point"));
        assert!(
            slide.html.contains("position:absolute") || slide.html.contains("position: absolute")
        );
        assert!(slide.html.contains("<svg"));
        assert!(slide.html.contains("#2563EB") || slide.html.contains("#2563eb"));
        assert!(slide.html.contains("MetricCell"));

        let search = doc
            .search_pptx("metriccell", false, 20, &CancelToken::new())
            .expect("search");
        assert_eq!(search.total_hits, 1);
        assert_eq!(search.hits[0].slide_index, 0);
    }

    #[test]
    fn resolves_clrmap_bgref_fillstyle_background_images_and_master_decorations() {
        let entries: &[(&str, &[u8])] = &[
            (
                "ppt/presentation.xml",
                br#"<?xml version="1.0" encoding="UTF-8"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:sldIdLst>
    <p:sldId id="256" r:id="rId1"/>
    <p:sldId id="257" r:id="rId2"/>
  </p:sldIdLst>
  <p:sldSz cx="12192000" cy="6858000"/>
</p:presentation>"#,
            ),
            (
                "ppt/_rels/presentation.xml.rels",
                br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>
</Relationships>"#,
            ),
            (
                "ppt/theme/theme1.xml",
                br#"<?xml version="1.0" encoding="UTF-8"?>
<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <a:themeElements>
    <a:clrScheme name="DarkPalette">
      <a:dk1><a:srgbClr val="0F172A"/></a:dk1>
      <a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
      <a:dk2><a:srgbClr val="1E293B"/></a:dk2>
      <a:lt2><a:srgbClr val="E2E8F0"/></a:lt2>
      <a:accent1><a:srgbClr val="38BDF8"/></a:accent1>
    </a:clrScheme>
    <a:fmtScheme name="Default">
      <a:bgFillStyleLst>
        <a:solidFill><a:schemeClr val="phClr"/></a:solidFill>
        <a:gradFill>
          <a:gsLst>
            <a:gs pos="0"><a:schemeClr val="phClr"/></a:gs>
            <a:gs pos="100000"><a:schemeClr val="phClr"><a:shade val="50000"/></a:schemeClr></a:gs>
          </a:gsLst>
          <a:lin ang="5400000"/>
        </a:gradFill>
      </a:bgFillStyleLst>
    </a:fmtScheme>
  </a:themeElements>
</a:theme>"#,
            ),
            (
                "ppt/slideMasters/_rels/slideMaster1.xml.rels",
                br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdTheme" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>
</Relationships>"#,
            ),
            (
                "ppt/slideMasters/slideMaster1.xml",
                br#"<?xml version="1.0" encoding="UTF-8"?>
<p:sldMaster xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld>
    <p:bg><p:bgRef idx="1002"><a:schemeClr val="bg1"/></p:bgRef></p:bg>
    <p:spTree>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="MasterPrompt"/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
        <p:txBody><a:p><a:r><a:t>ClickToEditMasterPlaceholder</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="3" name="MasterBanner"/><p:nvPr/></p:nvSpPr>
        <p:spPr>
          <a:xfrm><a:off x="0" y="0"/><a:ext cx="12192000" cy="457200"/></a:xfrm>
          <a:prstGeom prst="rect"/>
          <a:solidFill><a:schemeClr val="accent1"/></a:solidFill>
        </p:spPr>
      </p:sp>
    </p:spTree>
  </p:cSld>
  <p:clrMap bg1="dk1" tx1="lt1" bg2="dk2" tx2="lt2" accent1="accent1"/>
</p:sldMaster>"#,
            ),
            (
                "ppt/slideLayouts/_rels/slideLayout1.xml.rels",
                br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdM" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>
</Relationships>"#,
            ),
            (
                "ppt/slideLayouts/slideLayout1.xml",
                br#"<?xml version="1.0" encoding="UTF-8"?>
<p:sldLayout xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree/></p:cSld></p:sldLayout>"#,
            ),
            (
                "ppt/slides/_rels/slide1.xml.rels",
                br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdL" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
</Relationships>"#,
            ),
            (
                "ppt/slides/slide1.xml",
                br#"<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp><p:txBody><a:p><a:r><a:t>DarkBgSlideText</a:t></a:r></a:p></p:txBody></p:sp>
  </p:spTree></p:cSld>
</p:sld>"#,
            ),
            (
                "ppt/slides/_rels/slide2.xml.rels",
                br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdL" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
  <Relationship Id="rIdBgImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/bg.png"/>
</Relationships>"#,
            ),
            (
                "ppt/slides/slide2.xml",
                br#"<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:cSld>
    <p:bg><p:bgPr><a:blipFill><a:blip r:embed="rIdBgImg"/></a:blipFill></p:bgPr></p:bg>
    <p:spTree>
      <p:sp><p:txBody><a:p><a:r><a:t>BgImageSlide</a:t></a:r></a:p></p:txBody></p:sp>
    </p:spTree>
  </p:cSld>
</p:sld>"#,
            ),
            ("ppt/media/bg.png", b"\x89PNG\r\n\x1a\nPNG"),
        ];

        let mut cursor = Cursor::new(Vec::new());
        {
            let mut zw = zip::ZipWriter::new(&mut cursor);
            let opts = zip::write::SimpleFileOptions::default();
            for (name, data) in entries {
                zw.start_file(*name, opts).expect("start");
                zw.write_all(data).expect("write");
            }
            zw.finish().expect("finish");
        }
        let handle: Arc<dyn ResourceHandle> = Arc::new(MemHandle {
            uri: ResourceUri::parse("file:///D:/offices/dark_bg.pptx").expect("uri"),
            bytes: cursor.into_inner(),
        });

        let doc = PptxDoc::open(handle).expect("open pptx");
        let s0 = doc.get_slide(0).expect("slide 0");
        assert!(s0.html.contains("ov-slide-bg"), "got: {}", s0.html);
        assert!(s0.html.contains("linear-gradient"), "got: {}", s0.html);
        assert!(s0.html.contains("#0F172A") || s0.html.contains("#0f172a"));
        assert!(s0.html.contains("#38BDF8") || s0.html.contains("#38bdf8"));
        assert!(!s0.html.contains("ClickToEditMasterPlaceholder"));
        assert!(s0.html.contains("DarkBgSlideText"));

        let s1 = doc.get_slide(1).expect("slide 1");
        assert!(s1.html.contains("data-ov-media=\"slidebg_1_rIdBgImg\""));
        let (bg_bytes, mime) = doc
            .media
            .read_media("slidebg_1_rIdBgImg")
            .expect("bg media");
        assert_eq!(mime, "image/png");
        assert!(bg_bytes.starts_with(b"\x89PNG"));
    }

    #[test]
    fn slide_cache_evicts_by_byte_budget() {
        let make_slide = |idx: u32, html_len: usize| PptxSlideContent {
            slide_index: idx,
            title: format!("Slide {idx}"),
            html: "x".repeat(html_len),
            aspect_ratio: 16.0 / 9.0,
            canvas_width: 960.0,
            canvas_height: 540.0,
            notes: None,
        };
        let mut cache = SlideCache::with_max_bytes(2100);
        cache.insert(0, make_slide(0, 400));
        cache.insert(1, make_slide(1, 400));
        assert!(cache.get(0).is_some());
        assert!(cache.get(1).is_some());

        // Inserting slide 2 exceeds the byte budget and evicts LRU oldest (0).
        cache.insert(2, make_slide(2, 400));
        assert!(cache.get(0).is_none());
        assert!(cache.get(1).is_some());
        assert!(cache.get(2).is_some());

        // A single slide larger than the whole budget is never resident.
        cache.insert(3, make_slide(3, 5000));
        assert!(cache.get(3).is_none());

        cache.clear();
        assert_eq!(cache.total_bytes, 0);
        assert!(cache.slides.is_empty());
    }

    #[test]
    fn case_insensitive_match_maps_back_when_lowercasing_changes_byte_length() {
        // Each of these lowercases to a different number of UTF-8 bytes (sharp S, Kelvin sign,
        // dotted capital I, Ohm sign); the text in front of the match shifts every offset found
        // in the lowercased copy.
        for prefix_char in ['ẞ', '\u{212A}', 'İ', '\u{2126}'] {
            let plain = format!(
                "{} Quarterly REVENUE grew",
                prefix_char.to_string().repeat(40)
            );
            assert_ne!(
                plain.len(),
                plain.to_lowercase().len(),
                "{prefix_char} must shift"
            );
            let (start, end) = find_on_slide(&plain, "revenue", false).expect("match");
            assert_eq!(&plain[start..end], "REVENUE", "prefix {prefix_char}");
            let snippet = build_snippet(&plain, start, end - start);
            assert!(
                snippet.contains("REVENUE"),
                "prefix {prefix_char}: {snippet}"
            );
        }
    }

    #[test]
    fn lowercase_ranges_cover_whole_characters_and_unchanged_text() {
        // Same byte length after lowercasing: offsets map one to one.
        let plain = "Ünïcödé 中文 Straße";
        let (start, end) = find_on_slide(plain, "中文", false).expect("cjk");
        assert_eq!(&plain[start..end], "中文");
        let (start, end) = find_on_slide(plain, "straße", false).expect("latin");
        assert_eq!(&plain[start..end], "Straße");

        // Final sigma: `str::to_lowercase` picks ς at a word end; both forms are two bytes.
        let plain = "ΟΔΟΣ ΚΑΙ ΑΛΛΑ";
        let (start, end) = find_on_slide(plain, "και", false).expect("greek");
        assert_eq!(&plain[start..end], "ΚΑΙ");

        // A needle matching only part of a character's expansion widens to that character.
        let plain = "xİy";
        let (start, end) = find_on_slide(plain, "i", false).expect("dotted capital I");
        assert_eq!(&plain[start..end], "İ");

        // Case-sensitive search uses the original offsets directly.
        let plain = "ẞẞ Revenue revenue";
        let (start, end) = find_on_slide(plain, "revenue", true).expect("exact");
        assert_eq!(&plain[start..end], "revenue");
        assert_eq!(start, plain.rfind("revenue").unwrap());
        assert!(find_on_slide(plain, "absent", false).is_none());
    }

    #[test]
    fn open_scans_only_slide_zero_and_scan_titles_populates_rest_with_cancel() {
        let entries: &[(&str, &[u8])] = &[
            (
                "[Content_Types].xml",
                br#"<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>"#,
            ),
            (
                "ppt/presentation.xml",
                br#"<?xml version="1.0" encoding="UTF-8"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:sldSz cx="9144000" cy="5143500"/>
  <p:sldIdLst>
    <p:sldId id="256" r:id="rId1"/>
    <p:sldId id="257" r:id="rId2"/>
  </p:sldIdLst>
</p:presentation>"#,
            ),
            (
                "ppt/_rels/presentation.xml.rels",
                br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>
</Relationships>"#,
            ),
            (
                "ppt/slides/slide1.xml",
                br#"<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree><p:sp>
    <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
    <p:txBody><a:p><a:r><a:t>First Slide</a:t></a:r></a:p></p:txBody>
  </p:sp></p:spTree></p:cSld>
</p:sld>"#,
            ),
            (
                "ppt/slides/slide2.xml",
                br#"<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree><p:sp>
    <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
    <p:txBody><a:p><a:r><a:t>Second Slide</a:t></a:r></a:p></p:txBody>
  </p:sp></p:spTree></p:cSld>
</p:sld>"#,
            ),
        ];

        let mut cursor = Cursor::new(Vec::new());
        {
            let mut zw = zip::ZipWriter::new(&mut cursor);
            let opts = zip::write::SimpleFileOptions::default();
            for (name, data) in entries {
                zw.start_file(*name, opts).expect("start");
                zw.write_all(data).expect("write");
            }
            zw.finish().expect("finish");
        }
        let handle: Arc<dyn ResourceHandle> = Arc::new(MemHandle {
            uri: ResourceUri::parse("file:///D:/offices/deferred.pptx").expect("uri"),
            bytes: cursor.into_inner(),
        });

        let doc = PptxDoc::open(handle).expect("open pptx");
        assert_eq!(doc.slide_count(), 2);
        assert_eq!(doc.summaries[0].title, "First Slide");
        assert_eq!(doc.summaries[1].title, "");

        let scanned = doc
            .scan_titles(1, 50, &CancelToken::new())
            .expect("scan titles");
        assert_eq!(scanned.summaries.len(), 1);
        assert_eq!(scanned.summaries[0].slide_index, 1);
        assert_eq!(scanned.summaries[0].title, "Second Slide");
        assert_eq!(scanned.next_slide, None);
        assert!(!scanned.truncated);

        let cancelled = CancelToken::new();
        cancelled.cancel();
        assert!(doc.scan_titles(1, 50, &cancelled).is_err());
    }
}
