import { Injectable } from '@nestjs/common';
import type { StepResolver } from '../../db/schema';
import { CompanyRoleAssignmentsService } from '../../iam/roles/company-role-assignments.service';
import { GroupRoleAssignmentsService } from '../../iam/roles/group-role-assignments.service';
import { UsersService } from '../../iam/users/users.service';
import { EmployeeReader } from '../../people/employees/employee-reader';
import { managerAt, type StepCandidates } from './step-resolution';

/**
 * Who could approve, read through people's and IAM's exported services (APR-01, ADR 0010): the
 * manager chain, position holders, role holders and membership. A member is a user with an active
 * account and an active employment or a company role in the company.
 */
@Injectable()
export class ApproverDirectory {
  constructor(
    private readonly employees: EmployeeReader,
    private readonly companyRoles: CompanyRoleAssignmentsService,
    private readonly groupRoles: GroupRoleAssignmentsService,
    private readonly users: UsersService,
  ) {}

  /** The candidates of one step for a requester, members with an active account only. */
  async candidates(
    companyId: string,
    resolver: StepResolver,
    requesterEmployeeId: string,
  ): Promise<StepCandidates> {
    const resolved = await this.resolverUsers(companyId, resolver, requesterEmployeeId);
    const admins = await this.admins(companyId);
    const members = await this.activeMembers(companyId, resolved);
    return {
      resolved: resolved.filter((id) => members.has(id)),
      hrAdmins: admins.hrAdmins,
      companyAdmins: admins.companyAdmins,
    };
  }

  /** The HR Admins and Company Admins of the company with an active account. */
  async admins(companyId: string): Promise<{ hrAdmins: string[]; companyAdmins: string[] }> {
    const hr = await this.companyRoles.holderUserIds(companyId, 'hr_admin');
    const admins = await this.companyRoles.holderUserIds(companyId, 'company_admin');
    const active = await this.activeAccounts([...hr, ...admins]);
    return {
      hrAdmins: hr.filter((id) => active.has(id)),
      companyAdmins: admins.filter((id) => active.has(id)),
    };
  }

  /** Which of these users are members of the company with an active account. */
  async activeMembers(companyId: string, userIds: readonly string[]): Promise<Set<string>> {
    if (userIds.length === 0) {
      return new Set();
    }
    const active = await this.activeAccounts(userIds);
    const candidates = [...active];
    const employed = await this.employees.activeEmployeeIdsByUser(companyId, candidates);
    const withRole = await this.companyRoles.usersWithAnyRole(companyId, candidates);
    return new Set(candidates.filter((id) => employed.has(id) || withRole.has(id)));
  }

  /** The active employee record of each user in the company (display only). */
  employeeIdsOf(companyId: string, userIds: readonly string[]): Promise<Map<string, string>> {
    return this.employees.activeEmployeeIdsByUser(companyId, userIds);
  }

  /** The active Group Super Admins (`approval.unassigned`). */
  superAdmins(): Promise<string[]> {
    return this.groupRoles.activeHolderIds('group_super_admin');
  }

  /** Full names and languages of users, by ID. */
  async people(
    userIds: readonly string[],
  ): Promise<Map<string, { fullName: string; locale: 'id' | 'en' }>> {
    const rows = await this.users.findMany(userIds);
    return new Map(rows.map((row) => [row.id, { fullName: row.fullName, locale: row.locale }]));
  }

  /** The user of an employee record of the company. */
  async userOfEmployee(companyId: string, employeeId: string): Promise<string | undefined> {
    const [row] = await this.employees.rowsByIds(companyId, [employeeId]);
    return row?.userId;
  }

  private async resolverUsers(
    companyId: string,
    resolver: StepResolver,
    requesterEmployeeId: string,
  ): Promise<string[]> {
    switch (resolver.type) {
      case 'direct_manager':
      case 'manager_level_n': {
        const chain = await this.employees.managerChain(companyId, requesterEmployeeId);
        const level = resolver.type === 'direct_manager' ? 1 : resolver.level;
        const manager = managerAt(chain, level);
        return manager === undefined || manager.status !== 'active' ? [] : [manager.userId];
      }
      case 'role':
        return this.companyRoles.holderUserIds(companyId, resolver.role);
      case 'position':
        return this.employees.positionHolderUserIds(
          companyId,
          resolver.positionId,
          await this.employees.today(companyId),
        );
      case 'user':
        return [resolver.userId];
    }
  }

  private async activeAccounts(userIds: readonly string[]): Promise<Set<string>> {
    const rows = await this.users.findMany(userIds);
    return new Set(rows.filter((row) => row.status === 'active').map((row) => row.id));
  }
}
