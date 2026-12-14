import { describe, expect, it } from 'vitest';
import { applyLogLine, effectiveTotal, initialState, percent } from '../../src/services/transfer.service.js';

const statsLine = (stats: Record<string, unknown>) => JSON.stringify({ level: 'notice', msg: 'x', stats });

describe('applyLogLine', () => {
  it('reads rclone JSON stats', () => {
    const s = initialState({ bytes: 0, files: 0 }, 0);
    expect(
      applyLogLine(
        s,
        statsLine({
          bytes: 500,
          totalBytes: 1000,
          speed: 100,
          eta: 5,
          elapsedTime: 5,
          transfers: 1,
          totalTransfers: 3,
          errors: 0,
          transferring: [{ name: 'a.bin', percentage: 50, bytes: 500, size: 1000, speed: 100 }],
        }),
        5000,
      ),
    ).toBe(true);
    expect(s.bytes).toBe(500);
    expect(percent(s)).toBe(50);
    expect(s.speed).toBe(100);
    expect(s.avgSpeed).toBe(100);
    expect(s.etaSeconds).toBe(5);
    expect(s.transfersDone).toBe(1);
    expect(s.active[0]?.name).toBe('a.bin');
  });

  it('derives speed from byte deltas when rclone reports 0', () => {
    const s = initialState({ bytes: 0, files: 0 }, 0);
    applyLogLine(s, statsLine({ bytes: 1000, totalBytes: 4000, speed: 0 }), 1000);
    expect(s.speed).toBe(1000);
    expect(s.etaSeconds).toBe(3);
  });

  it('uses the pre-scanned total when rclone has not listed everything yet', () => {
    const s = initialState({ bytes: 10_000, files: 5 }, 0);
    applyLogLine(s, statsLine({ bytes: 1000, totalBytes: 2000 }), 1000);
    expect(effectiveTotal(s)).toBe(10_000);
    expect(percent(s)).toBe(10);
  });

  it('counts completed files, failures and retries', () => {
    const s = initialState({ bytes: 0, files: 0 });
    applyLogLine(s, JSON.stringify({ level: 'error', msg: 'permission denied', object: 'x.txt' }));
    applyLogLine(s, JSON.stringify({ level: 'error', msg: 'Attempt 1/3 failed with 1 errors and: boom' }));
    applyLogLine(s, JSON.stringify({ level: 'info', msg: 'Copied (new)', object: 'y.txt' }));
    expect(s.failedFiles).toEqual(['x.txt']);
    expect(s.retries).toBe(1);
    expect(s.completedFiles).toEqual(['y.txt']);
    expect(s.lastError).toBe('x.txt: permission denied');
  });

  it('parses text stats from old rclone versions', () => {
    const s = initialState({ bytes: 0, files: 0 }, 0);
    applyLogLine(s, 'Transferred:   	    1.5 MiB / 3 MiB, 50%, 512 KiB/s, ETA 3s', 1000);
    expect(s.bytes).toBe(1.5 * 1024 * 1024);
    expect(s.totalBytes).toBe(3 * 1024 * 1024);
    expect(s.speed).toBe(512 * 1024);
  });

  it('ignores noise', () => {
    const s = initialState({ bytes: 0, files: 0 });
    expect(applyLogLine(s, '')).toBe(false);
    expect(applyLogLine(s, '{not json')).toBe(false);
    expect(applyLogLine(s, JSON.stringify({ level: 'info', msg: 'Starting bandwidth limiter' }))).toBe(false);
  });
});
