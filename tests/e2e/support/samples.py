"""Extend only the contract bridge's own disposable DOCX and EPUB fixtures."""
from pathlib import Path
import sys
from zipfile import ZipFile, ZIP_DEFLATED


def extend(source: Path, dest: Path, part: str, marker: bytes, insert: bytes):
    with ZipFile(source) as original, ZipFile(dest, 'x', ZIP_DEFLATED) as output:
        for entry in original.infolist():
            data = original.read(entry)
            if entry.filename == part:
                assert marker in data
                data = data.replace(marker, insert + marker, 1)
            output.writestr(entry.filename, data, compress_type=entry.compress_type)


if __name__ == '__main__':
    root = Path(sys.argv[1]).resolve()
    if not root.name.startswith('omniview-ipc-'):
        raise ValueError('Expected an IPC sandbox')
    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'generators'))
    if sys.argv[2] == 'sheet':
        from pdf_gen import _build_engineering_zoom_pdf
        (root / 'engineering.pdf').write_bytes(_build_engineering_zoom_pdf())
        sys.exit(0)
    if sys.argv[2] == 'gzip':
        import gzip
        with gzip.open(root / 'over.log.gz', 'xb', compresslevel=1) as stream:
            block = (b'2026-01-01 INFO ' + b'a' * 1007 + b'\n') * 1024
            for _ in range(257):
                stream.write(block)
        sys.exit(0)
    if sys.argv[2] == 'audio':
        from epub_gen import _sample_chime_wav
        with ZipFile(root / 'epubs/rich_sample.epub') as original, ZipFile(root / 'audio.epub', 'x') as output:
            for entry in original.infolist():
                data = original.read(entry)
                if entry.filename == 'OEBPS/content.opf':
                    data = data.replace(b'id="ch0"', b'id="ch0" media-overlay="speech"').replace(
                        b'</manifest>', b'<item id="speech" href="ch0.smil" media-type="application/smil+xml"/>'
                        b'<item id="audio" href="chime.wav" media-type="audio/wav"/></manifest>')
                output.writestr(entry.filename, data, compress_type=entry.compress_type)
            output.writestr('OEBPS/chime.wav', _sample_chime_wav())
            output.writestr('OEBPS/ch0.smil', b'<smil xmlns="http://www.w3.org/ns/SMIL" version="3.0"><body><seq>'
                            b'<par><text src="ch0.xhtml#sec1"/><audio src="chime.wav" clipBegin="0s" clipEnd="1s"/></par>'
                            b'<par><text src="ch0.xhtml#p1"/><audio src="chime.wav" clipBegin="1s" clipEnd="7s"/></par>'
                            b'</seq></body></smil>')
        sys.exit(0)
    if len(sys.argv) > 2 and sys.argv[2] == 'book':
        from epub_gen import _build_standard_multichapter, _build_vertical_ruby_cjk
        _build_standard_multichapter(root / 'standard.epub')
        _build_vertical_ruby_cjk(root / 'vertical.epub')
        sys.exit(0)
    paragraphs = b'<w:p><w:r><w:t>More text to scroll through.</w:t></w:r></w:p>'
    heading = b'<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>%s</w:t></w:r></w:p>'
    extend(root / 'offices/document_sample.docx', root / 'chapters.docx', 'word/document.xml',
           b'</w:body>', paragraphs * 1800 + heading % b'Late heading' + paragraphs * 15
           + heading % b'Last heading' + paragraphs * 70)
    extend(root / 'epubs/rich_sample.epub', root / 'scroll.epub', 'OEBPS/ch0.xhtml',
           b'</body>', '<p>café Straße カタカナ</p>'.encode() +
           b'<p>A long readable paragraph for continuous scrolling.</p>' * 260)
