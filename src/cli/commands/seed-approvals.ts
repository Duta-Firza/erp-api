import type { INestApplicationContext } from '@nestjs/common';
import { ApprovalFlowsService } from '../../approvals/flows/approval-flows.service';
import { DbContext } from '../../db/db-context';
import type { CompanyRow } from '../../db/schema';
import type { CliIo } from '../cli-io';

/**
 * The approval flows of the demo (APR-01): DF routes leave requests to the direct manager, then to
 * the HR Admins ("Atasan langsung → HR Admin"). Every other company and type uses the built-in
 * default. Skipped once DF has its own leave flow.
 */
export async function seedApprovals(
  app: INestApplicationContext,
  companies: ReadonlyMap<string, CompanyRow>,
  io: Pick<CliIo, 'out'>,
): Promise<void> {
  const df = companies.get('DF');
  if (df === undefined) {
    return;
  }
  const flows = app.get(ApprovalFlowsService);
  const seeded = await app.get(DbContext).withTenant(df.id, async () => {
    const current = await flows.get(df.id, 'leave_request', 'id');
    if (!current.isDefault) {
      return false;
    }
    await flows.save(
      df.id,
      'leave_request',
      {
        steps: [
          { resolver: { type: 'direct_manager' } },
          { resolver: { type: 'role', role: 'hr_admin' } },
        ],
        skipRepeatedApprover: true,
      },
      'id',
    );
    return true;
  });
  if (seeded) {
    io.out('Seeded the DF leave approval flow (direct manager, then HR Admin).');
  }
}
