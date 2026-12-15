import { vi } from 'vitest';
import { engineClient } from '../../services/engineClient';

// Mock the transport result, not CSV parsing. The real parser is covered by the contract bridge.
export function mockCsvWindow(cells: string[][], sourceLines = cells.map((_, i) => i), total = cells.length) {
  const records = cells.map((values, record) => ({cells:values, record, line:sourceLines[record], byte_offset:record*16, incomplete:false}));
  return vi.spyOn(engineClient,'textCsvWindow').mockImplementation(async (_,args) => {
    const matches = records.filter((r) => r.cells.some((v) => v.toLowerCase().includes(args.filter.toLowerCase())));
    const start = args.source_line === null ? args.start : Math.max(0,matches.filter(r=>r.line<=args.source_line!).length-1);
    return {start,total_records:total,matched_records:args.filter ? matches.length : total,header_matches:matches.includes(records[0]),complete:true,partial:false,scanned_bytes:100,asset_id:'1',header:records[0],rows:matches.slice(start,start+args.count)};
  });
}
