import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import {
  CreateUploadRequestDto,
  FileIdParamDto,
  FileUrlDto,
  UploadDto,
  UploadedFileDto,
  UploadIdParamDto,
} from './file.schemas';
import { UploadsService } from './uploads.service';

/**
 * File uploads and downloads (PLT-02). Session-only routes: the permission depends on the purpose,
 * so the service checks it (group logo: org.group_settings.update; company logo: org.company.update;
 * attachment: company membership; avatar: the signed-in user).
 */
@ApiTags('files')
@Controller({ path: 'files', version: '1' })
export class FilesController {
  constructor(private readonly uploads: UploadsService) {}

  @Post('uploads')
  @HttpCode(201)
  @ApiOperation({
    summary: 'Start an upload',
    description:
      'Checks the purpose, type, size and rights, and returns a presigned PUT URL (10 minutes) ' +
      'for the browser to upload to storage directly. The intent is kept for 15 minutes.',
  })
  @ZodResponse({ status: 201, type: UploadDto, description: 'Upload to `url`, then complete.' })
  @ApiProblems({
    401: 'UNAUTHENTICATED.',
    403: 'FORBIDDEN: no right to upload this purpose. ORIGIN_NOT_ALLOWED.',
    422:
      'FILE_TYPE_NOT_ALLOWED (mimeType), FILE_TOO_LARGE (sizeBytes), COMPANY_REQUIRED or ' +
      'COMPANY_NOT_FOUND (companyId), VALIDATION_FAILED.',
    503: 'STORAGE_UNAVAILABLE.',
  })
  async createUpload(@Body() body: CreateUploadRequestDto) {
    return this.uploads.create(body);
  }

  @Post('uploads/:uploadId/complete')
  @HttpCode(201)
  @ApiOperation({
    summary: 'Complete an upload',
    description:
      "Checks the stored object's size and first bytes against the declared type, moves it to " +
      'its final key, records the file and returns its ID with a download URL (5 minutes). A ' +
      'mismatch deletes the object.',
  })
  @ZodResponse({ status: 201, type: UploadedFileDto, description: 'The file.' })
  @ApiProblems({
    401: 'UNAUTHENTICATED.',
    403: 'FORBIDDEN. ORIGIN_NOT_ALLOWED.',
    404: 'UPLOAD_NOT_FOUND: unknown, expired or not yours.',
    422: 'UPLOAD_INCOMPLETE (nothing uploaded yet), FILE_CONTENT_MISMATCH.',
    503: 'STORAGE_UNAVAILABLE.',
  })
  async completeUpload(@Param() params: UploadIdParamDto) {
    return this.uploads.complete(params.uploadId);
  }

  @Get(':id/url')
  @ApiOperation({
    summary: 'Get a download URL',
    description:
      'A presigned GET URL valid for 5 minutes, with the original file name. Shared images: any ' +
      'signed-in user. Company files: members of the company.',
  })
  @ZodResponse({ status: 200, type: FileUrlDto, description: 'The URL.' })
  @ApiProblems({
    401: 'UNAUTHENTICATED.',
    404: 'NOT_FOUND: no such file, or not readable for you.',
    503: 'STORAGE_UNAVAILABLE.',
  })
  async getFileUrl(@Param() params: FileIdParamDto) {
    return this.uploads.downloadUrl(params.id);
  }
}
