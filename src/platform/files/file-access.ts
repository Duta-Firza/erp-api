import { Injectable } from '@nestjs/common';
import { currentUserId } from '../../common/context/request-context';
import { ProblemException } from '../../common/problem/problem.exception';
import { fieldProblem } from '../../common/problem/problems';
import type { FilePurpose } from '../../db/schema';
import { AccessService } from '../../iam/access/access.service';
import { EmploymentDirectory } from '../../iam/access/employment-directory';
import { MembershipService } from '../../iam/access/membership.service';
import type { PermissionCode } from '../../iam/access/permission-catalog';
import { resolvePermissions } from '../../iam/access/permission-resolution';
import { CompaniesService } from '../../org/companies/companies.service';
import { OpenableCompanies } from '../../org/tenant/openable-companies';
import { FILE_PURPOSE_RULES } from '../storage/file-purposes';

/** Who may upload and download import spreadsheets: PPL-04 employees, LEV-08 opening balances. */
const IMPORT_PERMISSIONS: readonly PermissionCode[] = [
  'people.employee.manage',
  'leave.balance.adjust',
];

/** Who may upload which purpose, and in which companies a user may read files (PLT-02). */
@Injectable()
export class FileAccess {
  constructor(
    private readonly access: AccessService,
    private readonly membership: MembershipService,
    private readonly companies: CompaniesService,
    private readonly openable: OpenableCompanies,
    private readonly employments: EmploymentDirectory,
  ) {}

  /**
   * Checks an upload: the group logo needs `org.group_settings.update` and a company logo
   * `org.company.update` (group permissions); an avatar (PPL-05 sets it) and a feedback screenshot
   * (OPS-06) need a session only;
   * an attachment needs membership of the company, and an import spreadsheet
   * `people.employee.manage` (PPL-04) or `leave.balance.adjust` (LEV-08) there. Company purposes
   * need `companyId`.
   */
  async requireUpload(
    userId: string,
    purpose: FilePurpose,
    companyId: string | null,
  ): Promise<string | null> {
    const scope = FILE_PURPOSE_RULES[purpose].scope;
    if (scope === 'company' && companyId === null) {
      throw fieldProblem('COMPANY_REQUIRED', 'companyId', 'This purpose needs the company.');
    }
    switch (purpose) {
      case 'group_logo':
        await this.requireGroup(userId, 'org.group_settings.update');
        return null;
      case 'company_logo':
        await this.requireGroup(userId, 'org.company.update');
        if ((await this.companies.find(companyId ?? '')) === undefined) {
          throw fieldProblem('COMPANY_NOT_FOUND', 'companyId', 'No such company.');
        }
        return companyId;
      case 'avatar':
      case 'feedback_attachment':
        // OPS-06: any signed-in user may attach a screenshot to their feedback.
        return null;
      case 'attachment':
        if (!(await this.membership.resolve(userId, companyId ?? '')).canOpen) {
          throw forbidden();
        }
        return companyId;
      case 'import':
        await this.requireCompanyPermission(userId, companyId ?? '', IMPORT_PERMISSIONS);
        return companyId;
      case 'request_attachment': {
        // LEV-04: an active employment in the company, or leave.request.manage (HR records leave).
        const access = await this.membership.resolve(userId, companyId ?? '');
        if (
          !access.canOpen ||
          !(
            (await this.employments.activeEmploymentCount(userId, companyId ?? '')) > 0 ||
            access.permissions.company.has('leave.request.manage')
          )
        ) {
          throw forbidden();
        }
        return companyId;
      }
    }
  }

  /**
   * Who may get a download URL of a company file they can already see: import spreadsheets
   * (PPL-04, LEV-08, personal data) need `people.employee.manage` or `leave.balance.adjust` in the
   * company; other files need only membership.
   */
  async requireDownload(userId: string, purpose: FilePurpose, companyId: string): Promise<void> {
    if (purpose === 'request_attachment' || purpose === 'feedback_attachment') {
      // LEV-04: only the module endpoints, which check who may see the request, hand these out.
      throw new ProblemException({
        status: 404,
        code: 'NOT_FOUND',
        detail: 'Download this file from its request.',
      });
    }
    if (purpose === 'import') {
      await this.requireCompanyPermission(userId, companyId, IMPORT_PERMISSIONS);
    }
  }

  /** `403` unless the user can open the company and holds one of the permissions there. */
  private async requireCompanyPermission(
    userId: string,
    companyId: string,
    permissions: readonly PermissionCode[],
  ): Promise<void> {
    const access = await this.membership.resolve(userId, companyId);
    if (
      !access.canOpen ||
      !permissions.some((permission) => access.permissions.company.has(permission))
    ) {
      throw forbidden();
    }
  }

  /** The companies whose files the signed-in user may read: where they can open the company. */
  async readableCompanyIds(): Promise<string[]> {
    const userId = currentUserId();
    if (userId === null) {
      return [];
    }
    return (await this.openable.ofUser(userId)).companies.map((item) => item.company.id);
  }

  private async requireGroup(userId: string, permission: PermissionCode): Promise<void> {
    const { group } = resolvePermissions(await this.access.groupRoles(userId));
    if (!group.has(permission)) {
      throw forbidden();
    }
  }
}

function forbidden(): ProblemException {
  return new ProblemException({
    status: 403,
    code: 'FORBIDDEN',
    detail: 'You may not upload or read this file.',
  });
}
