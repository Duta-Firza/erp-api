import { describe, expect, it } from 'vitest';
import { updateGroupSettingsSchema } from './group-settings.schemas';

describe('updateGroupSettingsSchema', () => {
  it('accepts the three timezones and two languages', () => {
    for (const defaultTimezone of ['Asia/Jakarta', 'Asia/Makassar', 'Asia/Jayapura']) {
      expect(updateGroupSettingsSchema.safeParse({ defaultTimezone }).success).toBe(true);
    }
    for (const defaultLocale of ['id', 'en']) {
      expect(updateGroupSettingsSchema.safeParse({ defaultLocale }).success).toBe(true);
    }
  });

  it.each([
    { defaultTimezone: 'Asia/Singapore' },
    { defaultTimezone: 'UTC' },
    { defaultLocale: 'ms' },
    { name: ' x ' },
    { logoFileId: '0190a6f0-0000-7000-8000-000000000000' },
  ])('refuses %j', (input) => {
    expect(updateGroupSettingsSchema.safeParse(input).success).toBe(false);
  });

  it('trims the name', () => {
    expect(updateGroupSettingsSchema.parse({ name: '  Duta Firza  ' })).toEqual({
      name: 'Duta Firza',
    });
  });
});
