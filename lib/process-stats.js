// Select the process collector for the current host platform.

import os from 'node:os';
import * as linux from './proc-stats.js';
import * as darwin from './darwin-stats.js';

export {
  loadProcessSnapshot,
  toAgentProcessMap,
  _resetProcessSnapshotForTests,
} from './process-snapshot.js';

const windowsBackend = {
  collectPids: async () => [],
  sampleTree: async () => ({
    available: false,
    reason: 'unsupported_platform',
    cpuPercent: 0,
    memBytes: 0,
    swapBytes: 0,
    ioBps: 0,
    procCount: 0,
    pids: [],
  }),
  sampleNonTmuxByComm: async () => [],
  samplePidDetail: async () => null,
  readDiskIo: async () => new Map(),
  pruneStaleSamples: () => {},
  cpuCount: os.cpus().length,
};

export function getProcessBackend(platform = process.platform) {
  if (platform === 'darwin') return darwin;
  if (platform === 'win32') return windowsBackend;
  return linux;
}

const backend = getProcessBackend(process.platform);

export const collectPids = (...args) => backend.collectPids(...args);
export const sampleTree = (...args) => backend.sampleTree(...args);
export const sampleNonTmuxByComm = (...args) => backend.sampleNonTmuxByComm(...args);
export const samplePidDetail = (...args) => backend.samplePidDetail(...args);
export const readDiskIo = (...args) => backend.readDiskIo(...args);
export const pruneStaleSamples = (...args) => backend.pruneStaleSamples(...args);
export const cpuCount = backend.cpuCount;
