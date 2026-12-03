import { describe, expect, it } from 'vitest';
import { clockOutReminderType } from './attendance-notification-types';

const payload = {
  date: '2026-11-16',
  clockInTime: '08:02',
  timezone: 'Asia/Jakarta' as const,
  place: 'Jl. Sudirman 1',
};

describe('attendance.clock_out_reminder (ATT-11 on PLT-04)', () => {
  it('names the place in the app only', () => {
    const full = clockOutReminderType.render('id', payload, 'full');
    expect(full.body).toContain('Jl. Sudirman 1');
    const pub = clockOutReminderType.render('id', payload, 'public');
    expect(pub).toEqual({
      title: 'Anda belum absen pulang',
      body: 'Anda absen masuk pada 16 Nov 2026 pukul 08:02 WIB. Lakukan absen pulang setelah selesai bekerja.',
      path: '',
    });
    expect(clockOutReminderType.render('en', payload, 'public').body).not.toContain('Sudirman');
  });

  it('defaults to in-app, push and email with a 4-hour push lifetime', () => {
    expect(clockOutReminderType).toMatchObject({ inApp: true, email: true, push: true });
    expect(clockOutReminderType.ttlSeconds).toBe(4 * 3600);
  });
});
