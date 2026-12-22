import { describe, it, expect, vi, beforeEach } from 'vitest';
import { promisify } from 'node:util';

const execFileMock = vi.fn();

vi.mock('node:child_process', async () => {
  const { promisify: p } = await import('node:util');
  const execFile = Object.assign(
    (...args) => {
      const cb = args[args.length - 1];
      Promise.resolve(execFileMock(args[0], args[1], args[2]))
        .then((res) => cb(null, res?.stdout ?? '', res?.stderr ?? ''))
        .catch((err) => cb(err));
    },
    {
      [p.custom]: (cmd, args, opts) => Promise.resolve(execFileMock(cmd, args, opts))
        .then((res) => ({ stdout: res?.stdout ?? '', stderr: res?.stderr ?? '' })),
    },
  );
  return { execFile };
});

import { scanPorts } from '../../lib/ports.js';

describe('scanPorts shared process tree reuse', () => {
  beforeEach(() => {
    execFileMock.mockReset();
    execFileMock.mockImplementation(async (cmd) => {
      if (cmd === 'lsof') {
        return { stdout: 'p200\ncnode\nn*:5173\n' };
      }
      if (cmd === 'ss') {
        return { stdout: 'LISTEN 0 128 0.0.0.0:5173 0.0.0.0:* users:(("node",pid=200,fd=18))\n' };
      }
      if (cmd === 'netstat') {
        return { stdout: '  TCP    0.0.0.0:5173           0.0.0.0:0              LISTENING       200\r\n' };
      }
      if (cmd === 'ps') {
        return { stdout: '200 100\n' };
      }
      return { stdout: '' };
    });
  });

  it('reuses caller-provided childrenByPid Map without spawning ps', async () => {
    const childrenByPid = new Map([[100, [200]]]);
    const res = await scanPorts(new Map([['%1', 100]]), { childrenByPid });
    expect(res.get('%1')).toEqual([5173]);
    expect(execFileMock.mock.calls.some(([cmd]) => cmd === 'ps')).toBe(false);
    expect(typeof promisify).toBe('function');
  });

  it('falls back to buildProcessTree() when childrenByPid is omitted', async () => {
    const res = await scanPorts(new Map([['%1', 100]]));
    if (process.platform !== 'win32') {
      expect(res.get('%1')).toEqual([5173]);
      expect(execFileMock.mock.calls.some(([cmd]) => cmd === 'ps')).toBe(true);
    }
  });
});
