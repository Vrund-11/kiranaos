import { describe, expect, it } from 'vitest';
import { createWorkerConfig } from './index.js';

describe('@kiranaos/worker stub', () => {
  it('loads worker configuration cleanly', () => {
    const cfg = createWorkerConfig();
    expect(cfg.pollIntervalMs).toBeGreaterThanOrEqual(100);
    expect(cfg.supportedSyncOutcomes).toContain('APPLIED');
  });
});
