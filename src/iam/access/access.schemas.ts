import { z } from 'zod';
import { ASSIGNABLE_COMPANY_ROLE_CODES, PERMISSION_CODES, ROLE_CODES } from './permission-catalog';

export const roleCodeSchema = z.enum(ROLE_CODES).meta({ id: 'RoleCode' });
export const permissionCodeSchema = z.enum(PERMISSION_CODES).meta({ id: 'PermissionCode' });
export const assignableCompanyRoleCodeSchema = z
  .enum(ASSIGNABLE_COMPANY_ROLE_CODES)
  .meta({ id: 'AssignableCompanyRoleCode', description: 'Company roles that can be assigned.' });
