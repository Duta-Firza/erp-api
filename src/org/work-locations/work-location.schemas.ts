import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { paginatedSchema, paginationQueryShape } from '../../common/pagination/cursor';
import {
  addressInputSchema,
  booleanQuerySchema,
  instantSchema,
  searchQuerySchema,
  timezoneSchema,
} from '../../common/schemas/common.schemas';
import { structureCodeInputSchema, structureNameInputSchema } from '../structure/structure.schemas';

/** Latitude in degrees, −90 to 90. Stored with 6 decimals. */
export const latitudeSchema = z.number().min(-90).max(90).meta({ example: -6.2088 });
/** Longitude in degrees, −180 to 180. Stored with 6 decimals. */
export const longitudeSchema = z.number().min(-180).max(180).meta({ example: 106.8456 });
/** Matching radius in metres. */
export const radiusSchema = z.number().int().min(25).max(2000).meta({ example: 100 });

export const workLocationSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    code: z.string(),
    address: z.string().nullable(),
    latitude: z.number(),
    longitude: z.number(),
    radiusM: z.number().int(),
    timezone: timezoneSchema,
    archivedAt: instantSchema.nullable().meta({ description: 'Set while archived.' }),
    createdAt: instantSchema,
    createdBy: z.uuid().nullable(),
    updatedAt: instantSchema,
    updatedBy: z.uuid().nullable(),
  })
  .meta({ id: 'WorkLocation', description: 'An office or site with its map pin and radius.' });

export const workLocationListSchema = paginatedSchema(workLocationSchema, 'WorkLocationList');

export const workLocationRefSchema = z
  .object({ id: z.uuid(), code: z.string(), name: z.string(), archived: z.boolean() })
  .meta({ id: 'WorkLocationRef', description: 'A work location, as shown next to a record.' });

export const createWorkLocationSchema = z
  .strictObject({
    name: structureNameInputSchema,
    code: structureCodeInputSchema.meta({
      description: 'Unique in the company (WORK_LOCATION_CODE_TAKEN). Stored upper case.',
    }),
    address: addressInputSchema.nullable().optional(),
    latitude: latitudeSchema,
    longitude: longitudeSchema,
    radiusM: radiusSchema.optional().meta({ description: '25 to 2000 m. Default 100.' }),
    timezone: timezoneSchema.optional().meta({ description: 'Defaults to the company timezone.' }),
  })
  .meta({ id: 'CreateWorkLocationRequest' });

export const updateWorkLocationSchema = z
  .strictObject({
    name: structureNameInputSchema.optional(),
    code: structureCodeInputSchema.optional(),
    address: addressInputSchema.nullable().optional(),
    latitude: latitudeSchema.optional(),
    longitude: longitudeSchema.optional(),
    radiusM: radiusSchema.optional(),
    timezone: timezoneSchema.optional(),
  })
  .meta({ id: 'UpdateWorkLocationRequest', description: 'Only the fields to change.' });

export const listWorkLocationsQuerySchema = z
  .strictObject({
    query: searchQuerySchema.optional().meta({ description: 'Matches the name, code or address.' }),
    includeArchived: booleanQuerySchema.optional().meta({ description: 'Default false.' }),
    ...paginationQueryShape,
  })
  .meta({ id: 'ListWorkLocationsQuery' });

export const workLocationIdParamSchema = z.strictObject({ id: z.uuid() });

export class WorkLocationDto extends createZodDto(workLocationSchema) {}
export class WorkLocationListDto extends createZodDto(workLocationListSchema) {}
export class CreateWorkLocationDto extends createZodDto(createWorkLocationSchema) {}
export class UpdateWorkLocationDto extends createZodDto(updateWorkLocationSchema) {}
export class ListWorkLocationsQueryDto extends createZodDto(listWorkLocationsQuerySchema) {}
export class WorkLocationIdParamDto extends createZodDto(workLocationIdParamSchema) {}
