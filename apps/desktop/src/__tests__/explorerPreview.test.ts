import { describe, expect, it } from 'vitest';
import { isPreviewTab, previewKeyAction } from '../utils/explorerPreview';

const ctx = { isEditable: false, modalBlocking: false };

describe('explorer preview keys (OPEN-03)', () => {
  it('Esc and Space close, Enter promotes', () => {
    expect(previewKeyAction({ key: 'Escape' }, ctx)).toBe('close');
    expect(previewKeyAction({ key: ' ' }, ctx)).toBe('close');
    expect(previewKeyAction({ key: 'Enter' }, ctx)).toBe('promote');
    expect(previewKeyAction({ key: 'a' }, ctx)).toBeNull();
  });

  it('never fires while typing, composing, modal, modified or repeating', () => {
    expect(previewKeyAction({ key: ' ' }, { ...ctx, isEditable: true })).toBeNull();
    expect(previewKeyAction({ key: 'Escape' }, { ...ctx, modalBlocking: true })).toBeNull();
    expect(previewKeyAction({ key: ' ', ctrlKey: true }, ctx)).toBeNull();
    expect(previewKeyAction({ key: 'Enter', shiftKey: true }, ctx)).toBeNull();
    expect(previewKeyAction({ key: ' ', repeat: true }, ctx)).toBeNull();
    expect(previewKeyAction({ key: 'Enter', isComposing: true }, ctx)).toBeNull();
  });

  it('identifies preview tabs only by explicit flag', () => {
    expect(isPreviewTab({ preview: true })).toBe(true);
    expect(isPreviewTab({})).toBe(false);
    expect(isPreviewTab(null)).toBe(false);
    expect(isPreviewTab(undefined)).toBe(false);
  });
});
