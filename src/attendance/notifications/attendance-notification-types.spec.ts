import { describe, expect, it } from 'vitest';
import { clockOutReminderType, correctionAppliedType } from './attendance-notification-types';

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
      title: 'Kamu belum absen pulang',
      body: 'Kamu absen masuk pada 16 Nov 2026 pukul 08:02 WIB. Jangan lupa absen pulang setelah selesai bekerja, ya.',
      path: '',
    });
    expect(clockOutReminderType.render('en', payload, 'public').body).not.toContain('Sudirman');
  });

  it('defaults to in-app, push and email with a 4-hour push lifetime', () => {
    expect(clockOutReminderType).toMatchObject({ inApp: true, email: true, push: true });
    expect(clockOutReminderType.ttlSeconds).toBe(4 * 3600);
  });
});

describe('attendance.correction.applied (ATT-12)', () => {
  const applied = { correctionId: '0190f0f0-0000-7000-8000-000000000001', date: '2026-12-01' };

  it('names the date only, in both languages, and links the correction', () => {
    expect(correctionAppliedType.render('id', applied, 'public')).toEqual({
      title: 'Absensi dikoreksi',
      body: 'HR sudah mengoreksi absensimu pada 1 Des 2026.',
      path: 'attendance/corrections/0190f0f0-0000-7000-8000-000000000001',
    });
    expect(correctionAppliedType.render('en', applied, 'full').body).toBe(
      'HR has corrected your attendance on 1 Dec 2026.',
    );
  });

  it('is in the app only by default', () => {
    expect(correctionAppliedType).toMatchObject({
      category: 'attendance',
      inApp: true,
      email: false,
      push: false,
    });
  });
});
