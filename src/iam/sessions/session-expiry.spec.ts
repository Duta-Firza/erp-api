import { describe, expect, it } from 'vitest';
import {
  initialSessionTimes,
  isSessionExpired,
  SLIDE_THROTTLE_MS,
  sessionLifetime,
  slideSession,
} from './session-expiry';

const DAY = 24 * 60 * 60 * 1000;
const lifetime = sessionLifetime({ SESSION_IDLE_DAYS: 30, SESSION_MAX_DAYS: 90 });
const t0 = new Date('2026-12-01T00:00:00Z');
const at = (ms: number) => new Date(t0.getTime() + ms);

describe('session expiry', () => {
  it('starts with idle expiry and an absolute maximum', () => {
    expect(initialSessionTimes(t0, lifetime)).toEqual({
      createdAt: t0,
      lastSeenAt: t0,
      expiresAt: at(30 * DAY),
      absoluteExpiresAt: at(90 * DAY),
    });
  });

  it('caps the first expiry at the maximum when the idle timeout is longer', () => {
    const short = sessionLifetime({ SESSION_IDLE_DAYS: 10, SESSION_MAX_DAYS: 5 });
    expect(initialSessionTimes(t0, short).expiresAt).toEqual(at(5 * DAY));
  });

  it('writes at most once per throttle interval', () => {
    const times = initialSessionTimes(t0, lifetime);
    expect(slideSession(times, at(SLIDE_THROTTLE_MS - 1), lifetime)).toBeNull();
    expect(slideSession(times, at(SLIDE_THROTTLE_MS), lifetime)).toEqual({
      lastSeenAt: at(SLIDE_THROTTLE_MS),
      expiresAt: at(SLIDE_THROTTLE_MS + 30 * DAY),
    });
  });

  it('slides the idle expiry but never past the absolute maximum', () => {
    const times = initialSessionTimes(t0, lifetime);
    expect(slideSession(times, at(70 * DAY), lifetime)?.expiresAt).toEqual(at(90 * DAY));
  });

  it('expires at the idle or the absolute limit, whichever comes first', () => {
    const times = initialSessionTimes(t0, lifetime);
    expect(isSessionExpired(times, at(30 * DAY - 1))).toBe(false);
    expect(isSessionExpired(times, at(30 * DAY))).toBe(true);
    const slid = { ...times, expiresAt: at(100 * DAY) };
    expect(isSessionExpired(slid, at(90 * DAY))).toBe(true);
  });
});
