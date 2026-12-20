import { render, screen, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { describe, expect, it } from 'vitest';
import { PdfPropertiesModal } from '../components/pdf/PdfPropertiesModal';
import { initI18nWithManifest } from '../i18n';
import type { PdfDocumentInfo, PdfSignatureInfo } from '../types/engine';

const INFO: PdfDocumentInfo = {
  plugin_installed: true,
  password_required: false,
  page_count: 2,
  title: 'signed.pdf',
  pages: [{ page_index: 0, width_pt: 595, height_pt: 842, label: '1' }],
  outline: [],
  metadata: {
    title: 'Signed',
    author: null,
    subject: null,
    keywords: null,
    creator: null,
    producer: null,
    creation_date: null,
    mod_date: null,
    pdf_version: '1.7',
    permissions: 0,
    encrypted: false,
  },
  attachments: [],
};

async function renderModal(signatures: PdfSignatureInfo | null, loading = false) {
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  return render(
    <I18nextProvider i18n={i18n}>
      <PdfPropertiesModal
        open
        info={INFO}
        currentPageMetric={INFO.pages[0]}
        fileSizeBytes={123456}
        signatures={signatures}
        signaturesLoading={loading}
        onClose={() => {}}
      />
    </I18nextProvider>,
  );
}

describe('PDF-03 read-only signature info', () => {
  it('lists signer metadata with an explicit not-verified note', async () => {
    await renderModal({
      signatures: [
        {
          index: 0,
          signer_name: 'Zhang San',
          signing_time: "D:20261220120000+08'00'",
          reason: 'Approved',
          location: 'Shanghai',
          contact_info: 'a@example.com',
          sub_filter: 'adbe.pkcs7.detached',
          byte_range: [0, 1000, 9194, 2000],
          contents_len: 4096,
          covers_file_end: false,
          has_appearance: true,
          field_name: 'Signature1',
        },
      ],
      sig_flags: 3,
      scan_truncated: false,
    });
    const section = await screen.findByTestId('pdf-signatures-section');
    expect(within(section).getByText(/have not been verified/)).toBeInTheDocument();
    expect(within(section).getByText('Zhang San')).toBeInTheDocument();
    expect(within(section).getByText('Approved')).toBeInTheDocument();
    expect(within(section).getByText('adbe.pkcs7.detached')).toBeInTheDocument();
    expect(
      within(section).getByText(/does not reach the current end of file/),
    ).toBeInTheDocument();
    expect(within(section).getByText(/visible stamp appearance/)).toBeInTheDocument();
    // Read-only display must never claim a verification outcome.
    expect(section.textContent).not.toMatch(/\bvalid\b|\btrusted\b/i);
  });

  it('shows the none-found state without a signature list', async () => {
    await renderModal({ signatures: [], sig_flags: null, scan_truncated: false });
    const section = await screen.findByTestId('pdf-signatures-section');
    expect(within(section).getByText('No digital signatures found.')).toBeInTheDocument();
    expect(screen.queryByTestId('pdf-signature-0')).not.toBeInTheDocument();
  });

  it('flags a truncated scan instead of claiming unsigned', async () => {
    await renderModal({ signatures: [], sig_flags: null, scan_truncated: true });
    const section = await screen.findByTestId('pdf-signatures-section');
    expect(within(section).getByText(/only part of it was scanned/)).toBeInTheDocument();
    expect(within(section).queryByText('No digital signatures found.')).not.toBeInTheDocument();
  });

  it('renders no signature section before the lazy fetch resolves', async () => {
    await renderModal(null);
    expect(await screen.findByTestId('pdf-properties-modal')).toBeInTheDocument();
    expect(screen.queryByTestId('pdf-signatures-section')).not.toBeInTheDocument();
  });
});
