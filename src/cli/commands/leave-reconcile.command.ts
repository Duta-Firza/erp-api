import type { INestApplicationContext } from '@nestjs/common';
import { cliContext, runWithContext } from '../../common/context/request-context';
import { LeaveReconciliationService } from '../../leave/ledger/leave-reconciliation.service';
import { CompaniesService } from '../../org/companies/companies.service';
import { CliError, type CliIo } from '../cli-io';

/**
 * `pnpm cli leave:reconcile [--company <code>]` (LEV-03): runs the ledger reconciliation for one or
 * every company, prints the counts and the errors, and exits non-zero when any error exists (the
 * Phase 3 exit criterion is a run with no error for every company).
 */
export async function runLeaveReconcile(
  app: INestApplicationContext,
  options: { company?: string | undefined },
  io: Pick<CliIo, 'out'>,
): Promise<number> {
  return runWithContext(cliContext('leave:reconcile'), async () => {
    const all = await app.get(CompaniesService).all({ activeOnly: true });
    const companies =
      options.company === undefined
        ? all
        : all.filter((company) => company.code === options.company?.toUpperCase());
    if (companies.length === 0) {
      throw new CliError(`No active company with the code ${options.company ?? ''}.`, 2);
    }
    let errors = 0;
    for (const company of companies) {
      const run = await app.get(LeaveReconciliationService).run(company.id, 'cli');
      errors += run.errorCount;
      io.out(
        `${company.code}: checked ${run.checkedCount}, ${run.errorCount} errors, ${run.issueCount - run.errorCount} warnings`,
      );
      for (const issue of run.issues.filter((item) => item.severity === 'error')) {
        io.out(
          `  ${issue.code} employee ${issue.employeeId ?? '-'} type ${issue.leaveTypeId ?? '-'}: ${issue.detail}`,
        );
      }
    }
    return errors;
  });
}
