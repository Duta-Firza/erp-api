import { Injectable } from '@nestjs/common';
import type { PermissionCode } from './permission-catalog';

/** Display flags of one company for the signed-in user, shown on `/me` companies. */
export interface CompanyCapabilityFlags {
  /** APR-02: the "Persetujuan" tab shows (the API still checks every decision). */
  readonly canApprove: boolean;
}

/**
 * A port for per-company display flags on `/me` (ADR 0010): approvals registers the source at
 * startup, so IAM does not depend on it. Without a source every flag is false.
 */
export interface CompanyCapabilitySource {
  flags(
    userId: string,
    companies: readonly { companyId: string; permissions: readonly PermissionCode[] }[],
  ): Promise<Map<string, CompanyCapabilityFlags>>;
}

@Injectable()
export class CompanyCapabilities {
  private source: CompanyCapabilitySource | undefined;

  register(source: CompanyCapabilitySource): void {
    this.source = source;
  }

  async flags(
    userId: string,
    companies: readonly { companyId: string; permissions: readonly PermissionCode[] }[],
  ): Promise<Map<string, CompanyCapabilityFlags>> {
    return (await this.source?.flags(userId, companies)) ?? new Map();
  }
}
