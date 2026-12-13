import { docClient } from './docClient';
import { epubClient } from './epubClient';
import { imageClient } from './imageClient';
import { officeClient } from './officeClient';
import { pdfClient } from './pdfClient';
import { snapshotClient } from './snapshotClient';
import { systemClient } from './systemClient';
import { textClient } from './textClient';

export {
  buildImageAssetUrl,
  buildMarkdownLocalImageUrl,
  buildMarkdownRemoteImageProxyUrl,
  buildOfficeDocxHtmlUrl,
  buildOfficeMediaAssetUrl,
  buildPdfPageAssetUrl,
  epubResourceCspSource,
  rewriteEpubResourceUrls,
  type PdfPageAssetOptions,
} from './assets';
export { nextEngineRequestId } from './transport';
export {
  docClient,
  epubClient,
  imageClient,
  officeClient,
  pdfClient,
  snapshotClient,
  systemClient,
  textClient,
};

export const engineClient = {
  ...systemClient,
  ...docClient,
  ...textClient,
  ...imageClient,
  ...epubClient,
  ...pdfClient,
  ...officeClient,
  ...snapshotClient,
};
