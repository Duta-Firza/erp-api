import { Body, Controller, Get, Patch } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { Public } from '../../common/auth/public.decorator';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import type { GroupSettingsRow } from '../../db/schema';
import { RequirePermission } from '../../iam/access/require-permission.decorator';
import { FilesService } from '../../platform/storage/files.service';
import { BrandingDto, GroupSettingsDto, UpdateGroupSettingsDto } from './group-settings.schemas';
import { GroupSettingsService } from './group-settings.service';

@ApiTags('org')
@Controller({ path: 'branding', version: '1' })
export class BrandingController {
  constructor(
    private readonly settings: GroupSettingsService,
    private readonly files: FilesService,
  ) {}

  @Public()
  @Get()
  @ApiOperation({ summary: 'Group branding for the login page', description: 'Public.' })
  @ZodResponse({
    status: 200,
    type: BrandingDto,
    description: 'The group name, logo and language.',
  })
  async getBranding() {
    const row = await this.settings.get();
    return {
      groupName: row.name,
      logoUrl: await this.files.imageUrl(row.logoFileId, 'group_logo', null),
      defaultLocale: row.defaultLocale,
    };
  }
}

@ApiTags('group')
@Controller({ path: 'group/settings', version: '1' })
export class GroupSettingsController {
  constructor(
    private readonly settings: GroupSettingsService,
    private readonly files: FilesService,
  ) {}

  private async toResponse(row: GroupSettingsRow) {
    return {
      name: row.name,
      logoFileId: row.logoFileId,
      logoUrl: await this.files.imageUrl(row.logoFileId, 'group_logo', null),
      defaultTimezone: row.defaultTimezone,
      defaultLocale: row.defaultLocale,
      updatedAt: row.updatedAt.toISOString(),
      updatedBy: row.updatedBy,
    };
  }

  @Get()
  @RequirePermission('org.group_settings.read')
  @ApiOperation({ summary: 'Read the group settings' })
  @ZodResponse({ status: 200, type: GroupSettingsDto, description: 'The group settings.' })
  @ApiProblems({ 403: 'FORBIDDEN: needs org.group_settings.read.' })
  async getGroupSettings() {
    return this.toResponse(await this.settings.get());
  }

  @Patch()
  @RequirePermission('org.group_settings.update')
  @ApiOperation({
    summary: 'Update the group settings',
    description:
      'Changes the name, default timezone, default language or logo. Existing companies keep ' +
      'their timezone. Audited with before and after values.',
  })
  @ZodResponse({ status: 200, type: GroupSettingsDto, description: 'The updated settings.' })
  @ApiProblems({
    403: 'FORBIDDEN: needs org.group_settings.update.',
    422: 'FILE_NOT_FOUND (logoFileId), or VALIDATION_FAILED: invalid or unknown fields.',
  })
  async updateGroupSettings(@Body() body: UpdateGroupSettingsDto) {
    return this.toResponse(await this.settings.update(body));
  }
}
