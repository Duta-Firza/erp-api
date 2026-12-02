import { Injectable } from '@nestjs/common';
import { currentUserId } from '../../common/context/request-context';
import type { CompanyRow } from '../../db/schema';
import { MembershipService } from '../../iam/access/membership.service';
import type { RoleCode } from '../../iam/access/permission-catalog';
import { UsersService } from '../../iam/users/users.service';
import { OpenableCompanies } from '../../org/tenant/openable-companies';
import { FilesService } from '../../platform/storage/files.service';
import { EmployeeReader, type EmploymentSummaryView } from '../employees/employee-reader';

/** One entry of "My companies" (PPL-02). */
export interface MyCompanyView {
  readonly company: CompanyRow;
  readonly logoUrl: string | null;
  readonly roles: RoleCode[];
  readonly isDefault: boolean;
  /** The active employment there, if any. */
  readonly employment: EmploymentSummaryView | null;
  /** Ended employments there ("Riwayat"), newest first. */
  readonly endedEmployments: EmploymentSummaryView[];
}

/**
 * "My companies" (PPL-02): the companies of `/me` with the person's roles and employments there.
 * The self context tells which companies have the person's employments; each summary is then read
 * in that company's tenant context, after the membership check the tenant guard makes. Nothing is
 * read about companies the person cannot open, so ended employments there never show (ADR 0009: no
 * group policy and no bypass).
 */
@Injectable()
export class MyCompaniesService {
  constructor(
    private readonly openable: OpenableCompanies,
    private readonly membership: MembershipService,
    private readonly reader: EmployeeReader,
    private readonly users: UsersService,
    private readonly files: FilesService,
  ) {}

  async list(): Promise<MyCompanyView[]> {
    const userId = currentUserId();
    const user = userId === null ? undefined : await this.users.findById(userId);
    if (user === undefined) {
      throw new Error('My companies need a signed-in user');
    }
    const own = await this.openable.ofUser(user.id);
    const employedIn = new Set(await this.reader.ownEmploymentCompanyIds());
    return Promise.all(
      own.companies.map(async ({ company, roles }) => {
        const employments =
          employedIn.has(company.id) && (await this.membership.resolve(user.id, company.id)).canOpen
            ? await this.reader.employmentsOfUser(company.id, user.id)
            : [];
        return {
          company,
          logoUrl: await this.files.imageUrl(company.logoFileId, 'company_logo', company.id),
          roles,
          isDefault: user.defaultCompanyId === company.id,
          employment: employments.find((item) => item.employee.status === 'active') ?? null,
          endedEmployments: employments.filter((item) => item.employee.status === 'ended'),
        };
      }),
    );
  }
}
