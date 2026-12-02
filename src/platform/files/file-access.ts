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
import { CompanyRoleAssignmentsService } from '../../iam/roles/company-role-assignments.service';
import { CompaniesService } from '../../org/companies/companies.service';
import { FILE_PURPOSE_RULES } from '../storage/file-purposes';

/** Who may upload which purpose, and in which companies a user may read files (PLT-02). */
@Injectable()
export class FileAccess {
  constructor(
    private readonly access: AccessService,
    private readonly membership: MembershipService,
    private readonly companyRoles: CompanyRoleAssignmentsService,
    private readonly employments: EmploymentDirectory,
    private readonly companies: CompaniesService,
  ) {}

  /**
   * Checks an upload: the group logo needs `org.group_settings.update` and a company logo
   * `org.company.update` (group permissions); an avatar needs a session only (PPL-05 sets it);
   * an attachment needs membership of the company. Company purposes need `companyId`.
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
        return null;
      case 'attachment':
        if (!(await this.membership.resolve(userId, companyId ?? '')).canOpen) {
          throw forbidden();
        }
        return companyId;
    }
  }

  /** The companies whose files the signed-in user may read: where they can open the company. */
  async readableCompanyIds(): Promise<string[]> {
    const userId = currentUserId();
    if (userId === null) {
      return [];
    }
    const { group } = resolvePermissions(await this.access.groupRoles(userId));
    if (group.has('org.company.access_any')) {
      return (await this.companies.all({ activeOnly: false })).map((company) => company.id);
    }
    const ids = new Set([
      ...(await this.companyRoles.ownAssignments()).map((row) => row.companyId),
      ...(await this.employments.ownActiveEmploymentCompanyIds()),
    ]);
    const active = await this.companies.findMany([...ids]);
    return active.filter((company) => company.status === 'active').map((company) => company.id);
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
