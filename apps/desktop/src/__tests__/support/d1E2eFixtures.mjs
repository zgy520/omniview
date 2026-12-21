// Test-only Node fixture builder for D1 Batch 1 full-stack E2E tests.
// Kept outside browser TS so no @types/node dependency is needed.
import { appendFile, mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Valid 2x2 RGBA PNG (same deterministic bytes used in ipc_contract.rs).
const PNG_2X2 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x02, 0x08, 0x06, 0x00, 0x00, 0x00, 0x72, 0xb6, 0x0d,
  0x24, 0x00, 0x00, 0x00, 0x12, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0xf8, 0xcf, 0xc0, 0xd0,
  0xc0, 0xf0, 0x1f, 0x0c, 0x21, 0x0c, 0x00, 0x3c, 0x5f, 0x06, 0xfb, 0x43, 0x98, 0x42, 0x3e, 0x00,
  0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

/**
 * Builds a classic little-endian uncompressed RGB multi-page TIFF buffer.
 * Matches `crates/omniview-viewer-image/src/tiff_pages.rs::append_rgb_ifd`.
 * @param {Array<{ width: number; height: number; rgb: [number, number, number]; orientation?: number; corruptStrip?: boolean }>} pages
 */
export function buildMultiPageTiff(pages) {
  const chunks = [];
  let offset = 0;
  const push = (buf) => {
    chunks.push(buf);
    offset += buf.length;
  };

  const header = Buffer.alloc(8);
  header.write('II', 0, 'ascii');
  header.writeUInt16LE(42, 2);
  header.writeUInt32LE(0, 4);
  push(header);

  const patchOffsets = [];
  const ifdOffsets = [];

  for (const page of pages) {
    const { width, height, rgb, orientation = 1, corruptStrip = false } = page;
    const pixelCount = width * height;
    const stripBytes = pixelCount * 3;
    let stripOffset = offset;
    if (corruptStrip) {
      // Point past EOF while leaving the IFD chain intact so only this page fails decoding.
      stripOffset = 0x7f000000;
    } else {
      const strip = Buffer.allocUnsafe(stripBytes);
      for (let i = 0; i < stripBytes; i += 3) {
        strip[i] = rgb[0];
        strip[i + 1] = rgb[1];
        strip[i + 2] = rgb[2];
      }
      push(strip);
    }

    const bpsOffset = offset;
    const bps = Buffer.alloc(6);
    bps.writeUInt16LE(8, 0);
    bps.writeUInt16LE(8, 2);
    bps.writeUInt16LE(8, 4);
    push(bps);

    const ifdOffset = offset;
    ifdOffsets.push(ifdOffset);

    const entries = [
      [256, 4, 1, width], // ImageWidth
      [257, 4, 1, height], // ImageLength
      [258, 3, 3, bpsOffset], // BitsPerSample
      [259, 3, 1, 1], // Compression = None
      [262, 3, 1, 2], // Photometric = RGB
      [273, 4, 1, stripOffset], // StripOffsets
      [274, 3, 1, orientation], // Orientation
      [277, 3, 1, 3], // SamplesPerPixel
      [278, 4, 1, height], // RowsPerStrip
      [279, 4, 1, stripBytes], // StripByteCounts
    ];

    const ifd = Buffer.alloc(2 + entries.length * 12 + 4);
    ifd.writeUInt16LE(entries.length, 0);
    for (let i = 0; i < entries.length; i += 1) {
      const [tag, type, count, value] = entries[i];
      const pos = 2 + i * 12;
      ifd.writeUInt16LE(tag, pos);
      ifd.writeUInt16LE(type, pos + 2);
      ifd.writeUInt32LE(count, pos + 4);
      if (type === 3 && count === 1) {
        ifd.writeUInt16LE(value, pos + 8);
        ifd.writeUInt16LE(0, pos + 10);
      } else {
        ifd.writeUInt32LE(value >>> 0, pos + 8);
      }
    }
    const nextPtrPos = offset + 2 + entries.length * 12;
    patchOffsets.push(nextPtrPos);
    push(ifd);
  }

  const full = Buffer.concat(chunks);
  full.writeUInt32LE(ifdOffsets[0], 4);
  for (let i = 0; i < ifdOffsets.length - 1; i += 1) {
    full.writeUInt32LE(ifdOffsets[i + 1], patchOffsets[i]);
  }
  return full;
}

export async function createD1E2eFixtures() {
  const dir = await mkdtemp(join(tmpdir(), 'ov-d1-e2e-'));

  // 1. TXT-03: Large (> 5.2 MiB, 6,200 lines) UTF-8 + CJK text file with a 5,000-char line.
  const largeTextLines = new Array(6200);
  largeTextLines[0] = 'HEADER-LINE-1-你好';
  largeTextLines[1] = 'second line plain utf8';
  largeTextLines[2] = 'L'.repeat(5000);
  const padPayload = 'x'.repeat(850);
  for (let i = 3; i < 6200; i += 1) {
    largeTextLines[i] = `line-${i + 1} ${padPayload}`;
  }
  const largeTextPath = join(dir, 'large-print.log');
  await writeFile(largeTextPath, `${largeTextLines.join('\n')}\n`, 'utf8');

  const emptyTextPath = join(dir, 'empty.txt');
  await writeFile(emptyTextPath, '', 'utf8');

  const peerTextPath = join(dir, 'peer.txt');
  await writeFile(peerTextPath, 'PEER-RIGHT-PANE-ONLY\nsecond peer line\n', 'utf8');

  const deletableTextPath = join(dir, 'deletable.txt');
  const deletableLines = Array.from({ length: 120 }, (_, i) => `deletable-line-${i + 1}`);
  await writeFile(deletableTextPath, `${deletableLines.join('\n')}\n`, 'utf8');

  // 2. IMG-02: Real 2-page heterogeneous RGB TIFF (400x200 and 240x360) + 3-page corrupt middle TIFF.
  const multiTiffPath = join(dir, 'multi-hetero.tif');
  await writeFile(
    multiTiffPath,
    buildMultiPageTiff([
      { width: 400, height: 200, rgb: [32, 128, 224], orientation: 1 },
      { width: 240, height: 360, rgb: [224, 96, 48], orientation: 1 },
    ]),
  );

  const corruptTiffPath = join(dir, 'corrupt-middle.tif');
  await writeFile(
    corruptTiffPath,
    buildMultiPageTiff([
      { width: 120, height: 80, rgb: [40, 180, 90], orientation: 1 },
      { width: 100, height: 100, rgb: [0, 0, 0], orientation: 1, corruptStrip: true },
      { width: 160, height: 200, rgb: [180, 60, 200], orientation: 1 },
    ]),
  );

  // 3. MD-03: Large (> 6.4 MiB, > 3,600 lines) chunked Markdown fixture with local PNG asset.
  const mdDir = join(dir, 'md');
  const mdImgDir = join(mdDir, 'images');
  await mkdir(mdImgDir, { recursive: true });
  await writeFile(join(mdImgDir, 'diagram.png'), PNG_2X2);

  const mdParts = [
    '---\ntitle: E2E Large Markdown\n---\n\n',
    '# Intro Heading\n\n',
    '![Diagram](images/diagram.png)\n\n',
    '> [!NOTE]\n> Alert body for hydration check.\n\n',
    '$$\n\\begin{equation}\nE = mc^2 \\label{eq:ein}\n\\end{equation}\n$$\n\n',
    '```math\nUniqueSearchNeedle + x^2\n```\n\n',
    'See footnote ref here[^fn1].\n\n',
  ];

  // Fill past 6 MiB and 3,200 lines; place one prose UniqueSearchNeedle in an unmounted middle chunk.
  const paraLine = 'p'.repeat(4000);
  for (let i = 0; i < 1650; i += 1) {
    if (i === 800) {
      mdParts.push('Middle unmounted paragraph with UniqueSearchNeedle inside.\n\n');
    } else {
      mdParts.push(`Paragraph ${i}: ${paraLine}\n\n`);
    }
  }
  // Ensure > 3,300 lines and place tail cross-chunk targets past line 3,300.
  mdParts.push(
    '# Deep Section\n\n',
    '## Deep Section\n\n',
    'Tail prose containing UniqueSearchNeedle once more.\n\n',
    'As shown in $\\eqref{eq:ein}$, energy relates to mass.\n\n',
    '<div id="author-anchor">AuthorBox</div>\n\n',
    '[Jump Author](#author-anchor) and [Jump Footnote](#ov-md-fn-1).\n\n',
    '[^fn1]: UniqueFootnoteNeedle in tail footnote.\n\n',
  );
  const mdDocPath = join(mdDir, 'doc.md');
  await writeFile(mdDocPath, mdParts.join(''), 'utf8');

  // 4. MD-03 bounded print fixture: ~8.6 MiB (< 16 MiB source clip, > 8 MiB MAX_MD_PRINT_HTML_BYTES)
  //    and > 2,000 lines so preview shows md-truncated-banner and print triggers md-print-truncated-banner.
  const overCapPath = join(mdDir, 'overcap.md');
  const overCapParts = [];
  const overCapLine = 'w'.repeat(3290);
  for (let i = 0; i < 260; i += 1) {
    const lines = Array.from({ length: 10 }, (_, j) => `s${i}-l${j}-${overCapLine}`).join('\n');
    overCapParts.push(`## Overcap ${i}\n\n${lines}\n\n`);
  }
  await writeFile(overCapPath, overCapParts.join(''), 'utf8');

  return {
    dir,
    largeTextUri: pathToFileURL(largeTextPath).toString(),
    emptyTextUri: pathToFileURL(emptyTextPath).toString(),
    peerTextUri: pathToFileURL(peerTextPath).toString(),
    deletableTextUri: pathToFileURL(deletableTextPath).toString(),
    multiPageTiffUri: pathToFileURL(multiTiffPath).toString(),
    corruptMiddleTiffUri: pathToFileURL(corruptTiffPath).toString(),
    largeMarkdownUri: pathToFileURL(mdDocPath).toString(),
    overCapMarkdownUri: pathToFileURL(overCapPath).toString(),
    async appendMarkdown(text) {
      await appendFile(mdDocPath, text, 'utf8');
    },
    async deleteFile(uri) {
      await unlink(fileURLToPath(uri));
    },
    async cleanup() {
      await rm(dir, { recursive: true, force: true });
    },
  };
}
