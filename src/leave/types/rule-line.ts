import type { LeavePolicy } from '../policies/policy-rules';

const format = (value: number) =>
  Number.isInteger(value) ? String(value) : String(value).replace('.', ',');

/** A short rule summary for lists and the type picker: "12 hari/tahun · setelah 12 bulan". */
export function ruleLine(policy: LeavePolicy, locale: 'id' | 'en'): string {
  const id = locale === 'id';
  const parts: string[] = [];
  if (policy.tracksBalance && policy.entitlementDays !== null) {
    if (policy.accrualMethod === 'milestone' && policy.milestoneYears !== null) {
      parts.push(
        id
          ? `${format(policy.entitlementDays)} hari tiap ${policy.milestoneYears} tahun`
          : `${format(policy.entitlementDays)} days every ${policy.milestoneYears} years`,
      );
    } else {
      parts.push(
        id
          ? `${format(policy.entitlementDays)} hari/tahun`
          : `${format(policy.entitlementDays)} days/year`,
      );
    }
  }
  if (policy.eligibilityMonths > 0) {
    parts.push(
      id ? `setelah ${policy.eligibilityMonths} bulan` : `after ${policy.eligibilityMonths} months`,
    );
  }
  if (policy.maxDaysPerRequest !== null) {
    parts.push(
      id
        ? `Maks. ${format(policy.maxDaysPerRequest)} hari`
        : `Max. ${format(policy.maxDaysPerRequest)} days`,
    );
  }
  if (policy.minNoticeDays > 0) {
    parts.push(
      id
        ? `Diajukan ${policy.minNoticeDays} hari sebelumnya`
        : `${policy.minNoticeDays} days’ notice`,
    );
  }
  if (policy.attachmentMode === 'required') {
    parts.push(id ? 'Lampiran wajib' : 'Attachment required');
  } else if (policy.attachmentMode === 'optional') {
    parts.push(
      policy.attachmentRequiredFromDays !== null
        ? id
          ? `Lampiran wajib mulai ${policy.attachmentRequiredFromDays} hari`
          : `Attachment required from ${policy.attachmentRequiredFromDays} days`
        : id
          ? 'Lampiran opsional'
          : 'Attachment optional',
    );
  }
  return parts.join(' · ');
}
