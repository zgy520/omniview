import { useAppStore } from '../../store/appStore';
import type { DocOpenResponse } from '../../types/engine';
import { recordDocOpenReady } from '../../utils/perfTrace';

export function markDocOpenReady(doc: DocOpenResponse, startPerf: number): void {
  useAppStore.getState().setDocStartPerf(doc.doc_id, startPerf);
  recordDocOpenReady(doc.doc_id, doc.viewer_kind, startPerf, doc.open_ms);
}
