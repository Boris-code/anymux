import { describe, it, expect } from 'vitest';
import { collectNodeInfo } from '../../lib/node/info.js';
import { statusFromNodeInfo } from '../../lib/servers/health-service.js';
import { isRelayable } from '../../lib/hub/proxy.js';

describe('workbench capability across a Hub', () => {
  it('preserves the independently versioned pane protocol and unavailable reason', async () => {
    for (const capability of [
      { available: true, protocol: 1, reason: null },
      { available: false, protocol: 1, reason: 'tmux_snapshot_required' },
    ]) {
      const info = await collectNodeInfo({ tmuxVersion: async () => 'next', controlTerminal: async () => capability });
      const status = statusFromNodeInfo('remote', info, { transport: 'ssh', latencyMs: 5, now: 0 });
      expect(status.capabilities.controlTerminal).toEqual(capability);
      expect(status.workspace).toEqual({ provider: 'tmux', transport: 'ssh', persistence: 'tmux' });
    }
  });
  it('keeps older nodes usable without declaring pane streams', async () => {
    const info = await collectNodeInfo({ tmuxVersion: async () => '3.4' });
    expect(info.capabilities).not.toHaveProperty('controlTerminal');
    expect(info.capabilities).not.toHaveProperty('windowStream');
    expect(info.capabilities).not.toHaveProperty('stageViews');
  });
  it('relays authenticated pane and window streams through the machine boundary', () => {
    expect(isRelayable('/ws/pane-stream/%251', { upgrade: true })).toBe(true);
    expect(isRelayable('/ws/pane-stream-unsafe/%251', { upgrade: true })).toBe(false);
    expect(isRelayable('/ws/window-stream/%402', { upgrade: true })).toBe(true);
    expect(isRelayable('/ws/window-stream-unsafe/@2', { upgrade: true })).toBe(false);
  });
  it('forwards windowStream capability alongside controlTerminal', async () => {
    const windowStream = { available: true, protocol: 1, binary: true, reason: null };
    const info = await collectNodeInfo({ tmuxVersion: async () => 'next', windowStream: async () => windowStream });
    expect(statusFromNodeInfo('remote', info, { transport: 'ssh', latencyMs: 5, now: 0 }).capabilities.windowStream).toEqual(windowStream);
  });
  it('forwards sync and async stageViews capability through collectNodeInfo and statusFromNodeInfo', async () => {
    for (const probe of [
      () => ({ available: true, version: 1 }),
      async () => ({ available: true, version: 1 }),
    ]) {
      const info = await collectNodeInfo({ tmuxVersion: async () => 'next', stageViews: probe });
      expect(info.capabilities.stageViews).toEqual({ available: true, version: 1 });
      expect(statusFromNodeInfo('local', info, { transport: 'local', latencyMs: 1, now: 0 }).capabilities.stageViews)
        .toEqual({ available: true, version: 1 });
    }
  });
  it('forwards richPane, legacyTerminal, and extended windowStream flags', async () => {
    const windowStream = { available: true, protocol: 1, snapshotVersion: 2, binary: true, richPane: true, binaryOutput: true, reason: null };
    const richPane = { available: true, version: 1 };
    const legacyTerminal = { available: false, deprecated: true, primary: 'window-stream' };
    const info = await collectNodeInfo({
      tmuxVersion: async () => 'next',
      windowStream: async () => windowStream,
      richPane: async () => richPane,
      legacyTerminal: () => legacyTerminal,
    });
    const status = statusFromNodeInfo('remote', info, { transport: 'ssh', latencyMs: 4, now: 0 });
    expect(status.capabilities.windowStream).toEqual(windowStream);
    expect(status.capabilities.richPane).toEqual(richPane);
    expect(status.capabilities.legacyTerminal).toEqual(legacyTerminal);
  });
});
