import type { BookmarkIntent, BookmarkOutcome, DocBookmarkItem } from '../../generated/core';
import { engineClient, nextEngineRequestId } from '../../services/engineClient';
import type { BookmarkPosition } from '../../viewers/bookmarkCapability';
import { subscribeViewerEvents } from '../../services/viewerEvents';

// File identity coordinates writes. Hydrated previews are local to the reading
// baseline/encoding; never copy a session's stale flag into a different binding.
const readers = new Set<BookmarkSession>();
const queues = new Map<string, Promise<void>>();
// In-flight only, indexed by a confirmed file (or an isolated session) and
// equivalent projection. Never join a read started before an invalidation.
const reads = new Map<string, Map<string, Promise<DocBookmarkItem[]>>>();
let subscription: ReturnType<typeof subscribeViewerEvents> | undefined;

function invalidateReaders(fileId?: string) {
  // Clear all affected in-flight reads before starting any replacement read.
  const affected = [...readers].filter(reader => fileId === undefined || reader.fileId === fileId);
  for (const reader of affected) reads.delete(reader.queueKey());
  for (const reader of affected) reader.refresh();
}
const onWindowFocus = () => invalidateReaders();

export class BookmarkSession {
  private sequence = 0;
  private pending = 0;
  private dirty = false;
  private live = false;
  private lease = 0;
  private loaded = false;
  private rows: DocBookmarkItem[] = [];

  constructor(readonly docId: number, readonly fileId: string, private readonly verified: boolean,
    private readonly projection: () => string, private readonly publish: (items: DocBookmarkItem[]) => void,
    private readonly fail: () => void) {}

  connect() {
    this.live = true;
    readers.add(this);
    let closed = false;
    if (!subscription) {
      subscription = subscribeViewerEvents(event => {
        if (event.event === 'bookmarks_changed') invalidateReaders(event.file_id);
      });
      window.addEventListener('focus', onWindowFocus);
    }
    void subscription.ready.then(() => { if (!closed) this.refresh(); }, () => { if (!closed) this.refresh(); });
    return () => {
      closed = true;
      this.live = false;
      this.lease++;
      this.sequence++;
      readers.delete(this);
      if (![...readers].some(r => r.queueKey() === this.queueKey())) reads.delete(this.queueKey());
      if (!readers.size) {
        subscription?.dispose();
        subscription = undefined;
        window.removeEventListener('focus', onWindowFocus);
      }
    };
  }

  refresh() {
    if (!this.live) return;
    const seq = ++this.sequence;
    if (this.pending) { this.dirty = true; return; }
    this.dirty = false;
    const projection = this.projection();
    const file = this.queueKey();
    const flights = reads.get(file) ?? new Map<string, Promise<DocBookmarkItem[]>>();
    reads.set(file, flights);
    let read = flights.get(projection);
    if (!read) {
      read = engineClient.docListBookmarks(this.docId);
      flights.set(projection, read);
      const forget = () => {
        flights.delete(projection);
        if (!flights.size && reads.get(file) === flights) reads.delete(file);
      };
      void read.then(forget, forget);
    }
    void read.then(items => {
      if (!this.live || seq !== this.sequence) return;
      if (projection !== this.projection()) { this.refresh(); return; }
      this.rows = items;
      this.loaded = true;
      this.publish(items);
    }).catch(() => { if (this.live && seq === this.sequence) this.fail(); });
  }

  queueKey() { return this.verified ? this.fileId : `session:${this.docId}`; }

  submit(prepare: () => Promise<{ intent: BookmarkIntent; position?: BookmarkPosition } | null>, current: () => boolean,
    onCommit?: (result: BookmarkOutcome) => void) {
    if (!this.live || !current()) return;
    const lease = this.lease;
    this.pending++;
    reads.delete(this.queueKey());
    this.sequence++;
    if (!this.loaded) this.dirty = true;
    // Both start at keydown, not when the preceding queued write finishes.
    const prepared = Promise.all([engineClient.docGetResourceStatus(this.docId, nextEngineRequestId()), prepare()])
      .then(([status, command]) => ({ status, command }), () => null);
    const key = this.queueKey();
    const write = (queues.get(key) ?? Promise.resolve()).then(async () => {
      const captured = await prepared;
      if (!this.live || this.lease !== lease || !current()) return;
      if (!captured?.status || !captured.command) throw new Error('bookmark_unavailable');
      const { intent, position } = captured.command;
      if (position && (captured.status.change === 'modified' || captured.status.change === 'replaced' ||
          captured.status.availability !== 'available' || captured.status.read_access !== 'available')) throw new Error('bookmark_source_changed');
      const result = await engineClient.docApplyBookmarkIntent({ docId: this.docId, expectedFileId: this.fileId,
        contentGeneration: captured.status.content_generation, intent });
      // Also invalidate other consumers locally: the host notification may be delayed.
      reads.delete(key);
      for (const reader of readers) if (reader !== this && reader.fileId === this.fileId) reader.refresh();
      if (!this.live) return;
      if (result.kind === 'added' && position) {
        this.rows = [...this.rows.filter(b => b.id !== result.id), { ...position, id: result.id, created_at: 0, stale: false, needs_review: false }];
        // The atomic reply carries no hydrated excerpt or creation time. Refresh
        // even when the native event arrived early (or has not arrived at all).
        this.dirty = true;
      } else if (result.kind === 'removed' || (result.kind === 'absent' && intent.kind === 'remove')) {
        const id = result.kind === 'removed' ? result.id : intent.kind === 'remove' ? intent.id : null;
        this.rows = this.rows.filter(b => b.id !== id);
      } else if (result.kind === 'cleared') this.rows = intent.kind === 'clear_unreviewed' ? this.rows.filter(b => !b.needs_review) : [];
      else if (result.kind === 'updated' && intent.kind === 'confirm') {
        this.rows = this.rows.map(b => b.id === result.id ? { ...b, needs_review: false } : b);
      } else if (result.kind === 'updated' && intent.kind === 'update') {
        this.rows = this.rows.map(b => b.id === result.id ? { ...b, title: intent.title, anchor: intent.anchor } : b);
      } else this.dirty = true;
      this.publish(this.rows);
      if (current()) onCommit?.(result);
    }).catch(() => {
      // A missing reply is not evidence of rollback. Re-read, never replay toggle.
      this.dirty = true;
      reads.delete(key);
      if (this.live && current()) this.fail();
    }).finally(() => {
      this.pending--;
      if (this.dirty && !this.pending) this.refresh();
      if (queues.get(key) === write) queues.delete(key);
    });
    queues.set(key, write);
  }
}
