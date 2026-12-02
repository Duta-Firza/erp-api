import { describe, expect, it } from 'vitest';
import { updateMeSchema } from '../me/me.schemas';
import { normalizePhone } from './person-data';

describe('normalizePhone', () => {
  it.each([
    ['+62 812-3456-7890', '+6281234567890'],
    ['0812 3456 7890', '+6281234567890'],
    ['(021) 555.1234', '+62215551234'],
    ['+1 415 555 0100', '+14155550100'],
  ])('normalizes %s', (input, expected) => {
    expect(normalizePhone(input)).toBe(expected);
  });

  it.each(['12345', '+0812345678', 'phone', '+62 812 3456 7890 1234 5'])('refuses %s', (input) => {
    expect(normalizePhone(input)).toBeNull();
  });
});

describe('the PATCH /me schema (PPL-05)', () => {
  it('accepts each field alone and normalizes the name and phone', () => {
    expect(updateMeSchema.parse({ fullName: '  Rina Wijaya ' })).toEqual({
      fullName: 'Rina Wijaya',
    });
    expect(updateMeSchema.parse({ phone: '0812-3456-7890' })).toEqual({ phone: '+6281234567890' });
    expect(updateMeSchema.parse({ locale: 'en' })).toEqual({ locale: 'en' });
    expect(updateMeSchema.parse({ showPhoneInDirectory: true })).toEqual({
      showPhoneInDirectory: true,
    });
    expect(updateMeSchema.parse({ avatarFileId: '0190a6f0-0000-7000-8000-000000000000' })).toEqual({
      avatarFileId: '0190a6f0-0000-7000-8000-000000000000',
    });
  });

  it('clears the phone and the photo with null, and the phone with an empty string', () => {
    expect(updateMeSchema.parse({ phone: null, avatarFileId: null })).toEqual({
      phone: null,
      avatarFileId: null,
    });
    expect(updateMeSchema.parse({ phone: '  ' })).toEqual({ phone: null });
  });

  it('needs at least one field', () => {
    expect(updateMeSchema.safeParse({}).success).toBe(false);
  });

  it.each([
    { email: 'other@example.test' },
    { fullName: 'A' },
    { fullName: 'x'.repeat(121) },
    { phone: '12345' },
    { locale: 'fr' },
    { avatarFileId: 'not-a-uuid' },
    { showPhoneInDirectory: 'yes' },
    { fullName: null },
  ])('refuses %j', (body) => {
    expect(updateMeSchema.safeParse(body).success).toBe(false);
  });
});
