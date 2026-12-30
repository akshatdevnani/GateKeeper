import { describe, expect, it } from 'vitest';
import type { TimeseriesRow } from '../api/types.ts';
import { parseServerTiming } from './format.ts';
import { pivotSpend, seriesKey } from './stats.ts';

const base = {
  requests: 1,
  saved_micros: 0,
  hit: 0,
  semantic: 0,
  miss: 1,
  bypass: 0,
  errors: 0,
  fallbacks: 0,
};

describe('pivotSpend', () => {
  it('keys series by tenant id so duplicate names stay separate and `t` cannot clobber time', () => {
    const rows: TimeseriesRow[] = [
      { ...base, t: '2026-12-01', tenant_id: 'a', tenant_name: 't', spend_micros: 5 },
      { ...base, t: '2026-12-01', tenant_id: 'b', tenant_name: 't', spend_micros: 7 },
      { ...base, t: '2026-12-01', tenant_id: 'a', tenant_name: 't', spend_micros: 1 },
    ];
    const { data, series } = pivotSpend(rows);
    expect(series).toEqual([
      { key: seriesKey('a'), label: 't' },
      { key: seriesKey('b'), label: 't' },
    ]);
    expect(data).toEqual([{ t: '2026-12-01', s_a: 6, s_b: 7 }]);
  });
});

describe('parseServerTiming', () => {
  it('reads gw and upstream, tolerating a missing upstream and desc params', () => {
    expect(parseServerTiming('gw;dur=1.5, upstream;dur=600')).toEqual({ gw: 1.5, upstream: 600 });
    expect(parseServerTiming('gw;dur=2')).toEqual({ gw: 2 });
    expect(parseServerTiming('gw;dur=3;desc="to-commit", upstream;dur=4;desc="to-commit"')).toEqual(
      { gw: 3, upstream: 4 },
    );
  });
});
