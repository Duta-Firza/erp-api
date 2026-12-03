import { Injectable, Logger } from '@nestjs/common';
import { ProblemException } from '../../common/problem/problem.exception';
import { DbContext } from '../../db/db-context';
import { ApprovalEngineService } from '../engine/approval-engine.service';
import { ApprovalDetailService, type ApprovalViewer } from '../instances/approval-detail.service';

/** At most this many items per bulk approval (APR-02). */
export const BULK_APPROVE_LIMIT = 50;

export interface BulkResult {
  readonly id: string;
  readonly result: 'approved' | 'advanced' | 'failed';
  readonly code: string | null;
  readonly detail: string | null;
}

/** The engine's own refusals, in the approver's language. Module refusals keep their detail. */
const ENGINE_DETAILS: Readonly<Record<string, Readonly<Record<'id' | 'en', string>>>> = {
  APPROVAL_ALREADY_DECIDED: {
    id: 'Pengajuan ini sudah diputuskan.',
    en: 'This request was already decided.',
  },
  APPROVAL_NOT_APPROVER: {
    id: 'Anda tidak dapat memutuskan langkah ini.',
    en: 'You cannot decide this step.',
  },
  NOT_FOUND: { id: 'Pengajuan tidak ditemukan.', en: 'Request not found.' },
};

/**
 * Bulk approval (APR-02): each item in its own tenant transaction, so one failure (already
 * decided, a module refusal) never stops the others. Each item is audited by the engine.
 */
@Injectable()
export class BulkApprovalService {
  private readonly logger = new Logger(BulkApprovalService.name);

  constructor(
    private readonly db: DbContext,
    private readonly engine: ApprovalEngineService,
    private readonly details: ApprovalDetailService,
  ) {}

  async approve(
    companyId: string,
    viewer: ApprovalViewer,
    items: readonly { id: string; step: number }[],
    note: string | null,
  ): Promise<BulkResult[]> {
    const results: BulkResult[] = [];
    for (const item of items) {
      try {
        const summary = await this.db.withTenant(companyId, async () => {
          await this.details.visible(companyId, item.id, viewer);
          return this.engine.decide({
            instanceId: item.id,
            step: item.step,
            userId: viewer.userId,
            decision: 'approve',
            text: note,
          });
        });
        results.push({
          id: item.id,
          result: summary.status === 'approved' ? 'approved' : 'advanced',
          code: null,
          detail: null,
        });
      } catch (error) {
        if (!(error instanceof ProblemException)) {
          this.logger.error(
            `Bulk approval of ${item.id} failed: ${error instanceof Error ? error.message : String(error)}`,
          );
          results.push({ id: item.id, result: 'failed', code: 'INTERNAL_ERROR', detail: null });
          continue;
        }
        const code = error.problem.code;
        results.push({
          id: item.id,
          result: 'failed',
          code,
          detail: ENGINE_DETAILS[code]?.[viewer.locale] ?? error.problem.detail,
        });
      }
    }
    return results;
  }
}
