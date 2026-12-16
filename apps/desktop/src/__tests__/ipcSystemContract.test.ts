import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { systemClient } from '../services/systemClient';
import { samples } from '../generated/fixtures';
import { startRustContractBridge, type RustContractBridge } from './support/rustContractBridge.mjs';

describe('Rust-owned Preferences, Entitlement & AdSlot IPC contracts (M7)', () => {
  let bridge: RustContractBridge;
  let fixtures: Record<string, string>;
  const requests: Array<{ command: string; args: unknown }> = [];

  beforeAll(async () => {
    bridge = await startRustContractBridge();
    fixtures = bridge.fixtures;
  }, 180_000);

  beforeEach(() => {
    requests.length = 0;
    mockIPC((command, args) => {
      requests.push({ command, args });
      return bridge.request(command, args);
    });
  });

  afterEach(() => clearMocks());
  afterAll(async () => {
    await bridge?.close();
  });

  it('persists preferences across engine restarts and normalizes wire JSON safely', async () => {
    expect(await systemClient.prefsGet('ext.missing')).toBeNull();
    expect(requests.at(-1)).toEqual({
      command: 'prefs_get',
      args: { key: 'ext.missing' },
    });

    await systemClient.prefsSet('ext.explicit_null', null);
    expect(await systemClient.prefsGet('ext.explicit_null')).toBeNull();

    await systemClient.prefsSet('ext.ui_theme', 'sepia');
    await systemClient.prefsSet('ext.nested_json', {
      label: '偏好🙂',
      dropped: undefined,
      arr: [1, undefined, Number.NaN, true],
    });
    await systemClient.prefsSet('ext.undef_value', undefined);
    expect(await systemClient.prefsGet('ext.undef_value')).toBeNull();

    // Restart engine on the same sandbox SQLite database to verify real persistence.
    await invoke('contract.restart_engine');

    expect(await systemClient.prefsGet('ext.ui_theme')).toBe('sepia');
    expect(await systemClient.prefsGet('ext.nested_json')).toEqual({
      label: '偏好🙂',
      arr: [1, null, null, true],
    });
  });

  it('accepts the viewer behaviour preferences the desktop shell persists', async () => {
    // The engine rejects unregistered keys, and the viewers swallow that rejection,
    // so a missing registration silently drops the user's choice on every restart.
    await systemClient.prefsSet('image.wheel_action', 'navigate');
    await systemClient.prefsSet('pdf.lossless_render', true);

    await invoke('contract.restart_engine');

    expect(await systemClient.prefsGet('image.wheel_action')).toBe('navigate');
    expect(await systemClient.prefsGet('pdf.lossless_render')).toBe(true);
  });

  it('verifies Ed25519 entitlement tokens, offline grace, tamper rejection, persistence, and clear', async () => {
    expect(await systemClient.entitlementStatus()).toEqual({
      tier: 'free',
      offline_grace_active: false,
    });
    expect(requests.at(-1)?.command).toBe('entitlement_status');

    const proStatus = await systemClient.entitlementApplyToken(fixtures.entitlementProToken);
    expect(requests.at(-1)).toEqual({
      command: 'entitlement_apply_token',
      args: { tokenJson: fixtures.entitlementProToken },
    });
    expect(proStatus).toEqual({
      tier: 'pro',
      offline_grace_active: false,
    });

    // Tampered and malformed tokens must reject without dropping the active Pro entitlement.
    const tampered = fixtures.entitlementProToken.replace('batch_export', 'tampered_export');
    await expect(systemClient.entitlementApplyToken(tampered)).rejects.toMatchObject({
      code: 'ENTITLEMENT_REQUIRED',
    });
    await expect(systemClient.entitlementApplyToken('{bad json')).rejects.toMatchObject({
      code: 'ENTITLEMENT_REQUIRED',
    });

    // Restart loads the verified token back from host secure store.
    await invoke('contract.restart_engine');
    expect(await systemClient.entitlementStatus()).toEqual({
      tier: 'pro',
      offline_grace_active: false,
    });

    // The grace fixture expired long ago with a bounded (<=30d) grace
    // window, so it no longer grants the paid tier.
    const graceStatus = await systemClient.entitlementApplyToken(fixtures.entitlementGraceToken);
    expect(graceStatus).toEqual({
      tier: 'free',
      offline_grace_active: false,
    });

    const cleared = await systemClient.entitlementClearToken();
    expect(requests.at(-1)?.command).toBe('entitlement_clear_token');
    expect(cleared).toEqual({
      tier: 'free',
      offline_grace_active: false,
    });

    await invoke('contract.restart_engine');
    expect(await systemClient.entitlementStatus()).toEqual({
      tier: 'free',
      offline_grace_active: false,
    });
  });

  it('links ad_slot_config with ad_privacy_consent, keeps browser fallback, and validates errors', async () => {
    // GDPR opt-in: consent defaults to off before user explicitly enables it.
    expect(await systemClient.adSlotConfig()).toEqual({
      enabled: false,
      delay_ms: 1500,
      consent_required: true,
      payload_ready: false,
    });

    await systemClient.prefsSet('ad_privacy_consent', true);
    expect(await systemClient.adSlotConfig()).toEqual({
      enabled: true,
      delay_ms: 1500,
      consent_required: false,
      payload_ready: false,
    });

    await systemClient.prefsSet('ad_privacy_consent', false);
    expect(await systemClient.adSlotConfig()).toEqual({
      enabled: false,
      delay_ms: 1500,
      consent_required: true,
      payload_ready: false,
    });

    await expect(invoke('prefs_get', {})).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    await expect(invoke('prefs_set', { key: 'missing_val' })).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });
    await expect(
      invoke('entitlement_apply_token', { token_json: fixtures.entitlementProToken }),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });

    // Non-Tauri browser fallbacks
    clearMocks();
    const win = window as unknown as { __TAURI_INTERNALS__?: unknown };
    const prevTauri = win.__TAURI_INTERNALS__;
    delete win.__TAURI_INTERNALS__;
    try {
      expect(await systemClient.prefsGet('ext.ui_theme')).toBeNull();
      await expect(systemClient.prefsSet('ext.ui_theme', 'dark')).resolves.toBeUndefined();
      expect(await systemClient.entitlementStatus()).toEqual({
        tier: 'free',
        offline_grace_active: false,
      });
      expect(await systemClient.adSlotConfig()).toEqual({
        enabled: false,
        delay_ms: 1500,
        consent_required: true,
        payload_ready: false,
      });
    } finally {
      if (prevTauri !== undefined) {
        win.__TAURI_INTERNALS__ = prevTauri;
      }
    }

    expect(samples.entitlementStatuses.map((s) => s.tier)).toEqual(['free', 'pro', 'pro_ai_addon']);
    expect(samples.adSlotConfig.payload_ready).toBe(false);
  });
});
