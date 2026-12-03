import { Injectable } from '@nestjs/common';
import { currentRequestContext } from '../../common/context/request-context';
import { unauthenticated } from '../../iam/auth/auth.guard';
import { UsersService } from '../../iam/users/users.service';
import type { ApprovalViewer } from './approval-detail.service';

/** The signed-in viewer of a tenant request, with their language and approval permissions. */
@Injectable()
export class ApprovalViewers {
  constructor(private readonly users: UsersService) {}

  async current(): Promise<ApprovalViewer> {
    const context = currentRequestContext();
    const actor = context?.actor;
    if (actor?.type !== 'user') {
      throw unauthenticated();
    }
    const permissions = context?.tenant?.permissions.company ?? new Set();
    return {
      userId: actor.userId,
      locale: (await this.users.findById(actor.userId))?.locale ?? 'id',
      canReadAll: permissions.has('approvals.request.read'),
      canManage: permissions.has('approvals.request.manage'),
    };
  }
}
