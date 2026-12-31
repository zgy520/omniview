export type ContentWidthMode = 'standard' | 'wide' | 'full';

import type { DocOpenResponse as DocOpenWireResponse, ErrorCode } from '../generated/core';
export type {
  AnchorCoordinate,
  AppError,
  DocumentCapabilities,
  DocumentMetadata,
  ErrorCode,
  JsonValue,
} from '../generated/core';

/** UI model after docClient explicitly narrows the wire's arbitrary JSON reading state. */
export type DocOpenResponse = Omit<DocOpenWireResponse, 'view_state'> & {
  detachedSource?: boolean;
  view_state: Record<string, unknown> | null;
  /** Explorer spacebar preview tab (OPEN-03): isolated, never persisted. */
  preview?: boolean;
};

export type WorkspaceSessionState = {
  open_uris: string[];
  active_uri: string | null;
  pinned_uris?: string[];
  directory_tabs?: { uri: string; index: number; pinned: boolean }[];
};

export type {
  AdSlotConfig,
  DocBookmarkItem,
  EntitlementStatus,
  EntitlementTier,
  PluginPolicy,
  PluginStatus,
  RecentFileSummary,
} from '../generated/core';

export type { TrayLabels } from '../generated/desktop/system';

/** Normalized UI error model derived from Rust `AppError` or JS/transport exceptions. */
export interface AppErrorPayload {
  code: ErrorCode;
  params: Record<string, unknown>;
  recoverable: boolean;
}

export type { EngineEvent as EngineEventPayload } from '../generated/core';
