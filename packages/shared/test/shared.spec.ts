import { describe, expect, it } from 'vitest';
import { dec, roundMoney, sumLines, toYER, shopDateKey, resolveLocale, dirFor } from '../src';

describe('money (SRS 4.1)', () => {
  it('keeps decimal precision', () => expect(dec('0.1').plus('0.2').toString()).toBe('0.3'));
  it('rejects JS numbers', () => expect(() => dec(0.1 as never)).toThrow(TypeError));
  it('rounds HALF_UP per currency', () => {
    expect(roundMoney('10.5', 'YER').toString()).toBe('11');
    expect(roundMoney('1.005', 'USD').toString()).toBe('1.01');
  });
  it('rounds lines before adding', () => expect(sumLines(['0.5', '0.5'], 'YER').toString()).toBe('2'));
  it('converts to YER', () => expect(toYER('10.25', 'USD', '535.5').toString()).toBe('5489'));
  it('rejects bad rates', () => {
    expect(() => toYER('1', 'USD', '0')).toThrow(RangeError);
    expect(() => toYER('1', 'YER', '2')).toThrow(RangeError);
  });
});
describe('time and language (SRS 4.2, 4.3)', () => {
  it('changes day at 21:00 UTC', () => {
    expect(shopDateKey(new Date('2026-12-31T20:59:59Z'))).toBe('2026-12-31');
    expect(shopDateKey(new Date('2026-12-31T21:00:00Z'))).toBe('2027-01-01');
  });
  it('defaults to Arabic RTL', () => {
    expect(resolveLocale()).toBe('ar');
    expect(dirFor(resolveLocale('en-US'))).toBe('ltr');
  });
});
