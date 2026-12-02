import { Injectable } from '@nestjs/common';
import { and, eq, lte } from 'drizzle-orm';
import { DbContext } from '../../db/db-context';
import { invitations } from '../../db/schema';
import { AuditService } from '../../platform/audit/audit.service';

/**
 * The daily `iam.invitations.expire` job (IAM-03): marks the company's `sent` invitations whose link
 * has expired as `expired`, each audited as `invitation · expire`. One tenant transaction per
 * company (multi-tenancy.md, background jobs).
 */
@Injectable()
export class InvitationExpiry {
  constructor(
    private readonly db: DbContext,
    private readonly audit: AuditService,
  ) {}

  async expireDue(companyId: string, now: Date = new Date()): Promise<number> {
    return this.db.withTenant(companyId, async (tx) => {
      const expired = await tx
        .update(invitations)
        .set({ status: 'expired' })
        .where(
          and(
            eq(invitations.companyId, companyId),
            eq(invitations.status, 'sent'),
            lte(invitations.expiresAt, now),
          ),
        )
        .returning({ id: invitations.id, userId: invitations.userId });
      for (const row of expired) {
        await this.audit.record({
          entityType: 'invitation',
          entityId: row.id,
          action: 'expire',
          changes: { status: { from: 'sent', to: 'expired' } },
          metadata: { userId: row.userId },
        });
      }
      return expired.length;
    });
  }
}
