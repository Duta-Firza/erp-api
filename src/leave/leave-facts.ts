import { Injectable } from '@nestjs/common';

/**
 * Facts about a company's leave that the type and settings rules need (LEV-01, LEV-02): pending
 * requests and balance holders per type, and whether ledger entries exist (the locks). The
 * ledger (LEV-03) and requests (LEV-04) fill them in; until then nothing exists.
 */
@Injectable()
export class LeaveFacts {
  async pendingRequestCounts(_companyId: string): Promise<Map<string, number>> {
    return new Map();
  }

  async balanceHolderCounts(_companyId: string): Promise<Map<string, number>> {
    return new Map();
  }

  async typeHasLedger(_companyId: string, _leaveTypeId: string): Promise<boolean> {
    return false;
  }

  /** Any ledger entry: the leave-year basis is locked. */
  async hasLedger(_companyId: string): Promise<boolean> {
    return false;
  }

  /** Any grant, accrual or opening balance: the start date is locked. */
  async hasGrants(_companyId: string): Promise<boolean> {
    return false;
  }
}
