import { describe, expect, it } from 'vitest';
import { filterRecentFiles, indexRecentFile } from '../utils/recentFiles';

function entry(name: string, hint = '') {
  return indexRecentFile({
    file_id: name, display_name: name, local_uri: `file:///private/${encodeURIComponent(name)}`,
    mime_or_ext: hint, file_size: null, last_opened_at: 1,
  });
}

describe('recent file matching', () => {
  it('matches every literal word across Unicode forms, preserving display names and recency', () => {
    const files = [entry('２０２６ 架构［v２］.PDF'), entry('架构.pdf'), entry('[V2] 架构-2026.pdf'), entry('2026架构[v2].md')];
    expect(filterRecentFiles(files, '  [v2]  架构\t2026 ', 'pdf')).toEqual([files[0], files[2]]);
    expect(filterRecentFiles(files, '.PDF', 'all')).toEqual(files.slice(0, 3));
    expect(filterRecentFiles(files, '  ', 'all')).toEqual(files);
    expect(filterRecentFiles(files, 'private', 'all')).toEqual([]);
    expect(files[0].file.display_name).toBe('２０２６ 架构［v２］.PDF');
    expect(filterRecentFiles([entry('Cafe\u0301.md')], 'café', 'markdown')).toHaveLength(1);
  });

  it.each([
    ['report', 'application/pdf', 'pdf'], ['photo.JPEG', '', 'image'], ['diagram', 'image/svg+xml', 'image'],
    ['contract.docx', '', 'word'], ['data.ods', '', 'excel'], ['sheet', '.XLSB', 'excel'],
    ['slides.pptx', '', 'powerpoint'], ['novel', 'application/epub+zip', 'epub'],
    ['server.LOG.GZ', 'gz', 'log'], ['readme.markdown', 'text/plain', 'markdown'],
    ['events.ndjson', '', 'json'], ['table.tsv', '', 'csv'], ['main.rs', '', 'text'],
    ['untitled', 'text/plain; charset=utf-8', 'text'], ['archive.unknown', '', 'other'],
  ])('groups %s (%s) as %s', (name, hint, expected) => {
    expect(entry(name, hint).format).toBe(expected);
  });
});
