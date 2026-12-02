import { SetMetadata } from '@nestjs/common';

export const IS_PUBLIC = 'erp:isPublic';

/**
 * Opts a controller or route out of authentication (IAM-01). Every other endpoint requires a valid
 * session. Public today: health, branding and login.
 */
export const Public = (): MethodDecorator & ClassDecorator => SetMetadata(IS_PUBLIC, true);
