"""Unit tests verifying determinism and encoding validity of Python QA data generators."""

from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from epub_gen import generate_epub_suite  # noqa: E402
from image_gen import generate_image_suite  # noqa: E402
from markdown_gen import generate_markdown_suite  # noqa: E402
from office_gen import generate_office_suite  # noqa: E402
from pdf_gen import generate_pdf_suite  # noqa: E402
from directory_tree_gen import build as build_directory_tree  # noqa: E402
from text_gen import generate_text_suite  # noqa: E402


class TestGenerators(unittest.TestCase):
    def test_smoke_generation_is_deterministic_and_decodable(self) -> None:
        with tempfile.TemporaryDirectory() as d1, tempfile.TemporaryDirectory() as d2:
            out1 = Path(d1)
            out2 = Path(d2)
            rec1 = generate_text_suite(out1, "smoke", seed=42)
            rec2 = generate_text_suite(out2, "smoke", seed=42)

            self.assertEqual(
                [(r["file"], r["bytes"], r["sha256"]) for r in rec1],
                [(r["file"], r["bytes"], r["sha256"]) for r in rec2],
            )

            # Verify every generated text file decodes cleanly with its declared encoding
            for r in rec1:
                raw = (out1 / r["file"]).read_bytes()
                if r["encoding"] == "utf-16-le":
                    self.assertTrue(raw.startswith(b"\xff\xfe"))
                    raw[2:].decode("utf-16-le")
                else:
                    raw.decode(r["encoding"])

    def test_image_smoke_generation_is_deterministic(self) -> None:
        with tempfile.TemporaryDirectory() as d1, tempfile.TemporaryDirectory() as d2:
            rec1 = generate_image_suite(Path(d1), "smoke", seed=42)
            rec2 = generate_image_suite(Path(d2), "smoke", seed=42)
            self.assertEqual(
                [(r["file"], r["bytes"], r["sha256"]) for r in rec1],
                [(r["file"], r["bytes"], r["sha256"]) for r in rec2],
            )
            self.assertTrue(any(r["file"] == "images/sample_exif_rot6.jpg" for r in rec1))
            self.assertTrue(any(r["file"] == "images/malicious.svg" for r in rec1))

    def test_epub_smoke_generation_is_deterministic(self) -> None:
        with tempfile.TemporaryDirectory() as d1, tempfile.TemporaryDirectory() as d2:
            rec1 = generate_epub_suite(Path(d1), "smoke", seed=42)
            rec2 = generate_epub_suite(Path(d2), "smoke", seed=42)
            self.assertEqual(
                [(r["file"], r["bytes"], r["sha256"]) for r in rec1],
                [(r["file"], r["bytes"], r["sha256"]) for r in rec2],
            )
            self.assertTrue(any(r["file"] == "epubs/standard_multichapter.epub" for r in rec1))
            self.assertTrue(any(r["file"] == "epubs/vertical_ruby_cjk.epub" for r in rec1))
            self.assertTrue(any(r["file"] == "epubs/media_av_sample.epub" for r in rec1))

    def test_pdf_smoke_generation_is_deterministic(self) -> None:
        with tempfile.TemporaryDirectory() as d1, tempfile.TemporaryDirectory() as d2:
            rec1 = generate_pdf_suite(Path(d1), "smoke", seed=42)
            rec2 = generate_pdf_suite(Path(d2), "smoke", seed=42)
            self.assertEqual(
                [(r["file"], r["bytes"], r["sha256"]) for r in rec1],
                [(r["file"], r["bytes"], r["sha256"]) for r in rec2],
            )
            self.assertTrue(any(r["file"] == "pdfs/standard_5p.pdf" for r in rec1))
            self.assertTrue(any(r["file"] == "pdfs/corrupted_xref.pdf" for r in rec1))

    def test_office_smoke_generation_is_deterministic(self) -> None:
        with tempfile.TemporaryDirectory() as d1, tempfile.TemporaryDirectory() as d2:
            rec1 = generate_office_suite(Path(d1), "smoke", seed=42)
            rec2 = generate_office_suite(Path(d2), "smoke", seed=42)
            self.assertEqual(
                [(r["file"], r["bytes"], r["sha256"]) for r in rec1],
                [(r["file"], r["bytes"], r["sha256"]) for r in rec2],
            )
            self.assertTrue(any(r["file"] == "offices/workbook_sample.xlsx" for r in rec1))
            self.assertTrue(any(r["file"] == "offices/document_sample.docx" for r in rec1))
            self.assertTrue(any(r["file"] == "offices/slides_sample.pptx" for r in rec1))
            self.assertTrue(any(r["file"] == "offices/legacy_sample.doc" for r in rec1))

    def test_markdown_smoke_generation_is_deterministic(self) -> None:
        with tempfile.TemporaryDirectory() as d1, tempfile.TemporaryDirectory() as d2:
            rec1 = generate_markdown_suite(Path(d1), "smoke", seed=42)
            rec2 = generate_markdown_suite(Path(d2), "smoke", seed=42)
            self.assertEqual(
                [(r["file"], r["bytes"], r["sha256"]) for r in rec1],
                [(r["file"], r["bytes"], r["sha256"]) for r in rec2],
            )
            files = {r["file"] for r in rec1}
            self.assertIn("markdown/reader_qa/docs/reader_defects.md", files)
            # Long-document mode needs rendered HTML above 256 K characters (~2.1 x the source).
            long_doc = next(
                r for r in rec1 if r["file"] == "markdown/reader_qa/docs/long_document.md"
            )
            self.assertGreater(long_doc["bytes"], 128 * 1024)
            # Both images sit next to the document folder on purpose: one is reached through
            # `../`, the other only through blocked escapes.
            self.assertIn("markdown/reader_qa/parent.svg", files)
            self.assertIn("markdown/reader_qa/outside.svg", files)
            doc = (Path(d1) / "markdown/reader_qa/docs/reader_defects.md").read_text("utf-8")
            self.assertIn("](../parent.svg)", doc)
            self.assertIn("..%5Coutside.svg", doc)
            self.assertNotIn("](../outside.svg)", doc)
            self.assertGreaterEqual(doc.count("needle "), 2001)
            # The large reading-position sample must exceed the 4 MiB small-file threshold.
            large = next(
                r for r in rec1 if r["file"] == "markdown/reader_qa/docs/reading_position_large.md"
            )
            self.assertGreater(large["bytes"], 4 * 1024 * 1024)


    def test_directory_tree_generator_parameters(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            out = str(Path(d) / "tree")
            summary = build_directory_tree(out, items=200, depth=3, links=4,
                                           long_names=2, hidden=3, force=False)
            self.assertGreaterEqual(summary["items_created"], 200)
            names = [p.name for p in Path(out).iterdir()]
            self.assertTrue(any(n.startswith(".hidden-") for n in names))
            self.assertTrue(any(n.startswith("long-") for n in names))
            with self.assertRaises(SystemExit):
                build_directory_tree(out, items=1, depth=1, links=0,
                                     long_names=0, hidden=0, force=False)

if __name__ == "__main__":
    unittest.main()
