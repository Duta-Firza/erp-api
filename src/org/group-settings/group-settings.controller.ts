import { Body, Controller, Get, Patch } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { Public } from '../../common/auth/public.decorator';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import type { GroupSettingsRow } from '../../db/schema';
import { RequirePermission } from '../../iam/access/require-permission.decorator';
import { BrandingDto, GroupSettingsDto, UpdateGroupSettingsDto } from './group-settings.schemas';
import { GroupSettingsService } from './group-settings.service';

@ApiTags('org')
@Controller({ path: 'branding', version: '1' })
export class BrandingController {
  constructor(private readonly settings: GroupSettingsService) {}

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
    return { groupName: row.name, logoUrl: null, defaultLocale: row.defaultLocale };
  }
}

@ApiTags('group')
@Controller({ path: 'group/settings', version: '1' })
export class GroupSettingsController {
  constructor(private readonly settings: GroupSettingsService) {}

  @Get()
  @RequirePermission('org.group_settings.read')
  @ApiOperation({ summary: 'Read the group settings' })
  @ZodResponse({ status: 200, type: GroupSettingsDto, description: 'The group settings.' })
  @ApiProblems({ 403: 'FORBIDDEN: needs org.group_settings.read.' })
  async getGroupSettings() {
    return toResponse(await this.settings.get());
  }

  @Patch()
  @RequirePermission('org.group_settings.update')
  @ApiOperation({
    summary: 'Update the group settings',
    description:
      'Changes the name, default timezone or default language. Existing companies keep their ' +
      'timezone. Audited with before and after values.',
  })
  @ZodResponse({ status: 200, type: GroupSettingsDto, description: 'The updated settings.' })
  @ApiProblems({
    403: 'FORBIDDEN: needs org.group_settings.update.',
    422: 'VALIDATION_FAILED: invalid or unknown fields (logoFileId is not accepted yet).',
  })
  async updateGroupSettings(@Body() body: UpdateGroupSettingsDto) {
    return toResponse(await this.settings.update(body));
  }
}

function toResponse(row: GroupSettingsRow) {
  return {
    name: row.name,
    logoFileId: row.logoFileId,
    logoUrl: null,
    defaultTimezone: row.defaultTimezone,
    defaultLocale: row.defaultLocale,
    updatedAt: row.updatedAt.toISOString(),
    updatedBy: row.updatedBy,
  };
}
