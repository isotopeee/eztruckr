import { z } from 'zod';
import { isYardType, yardTypeSchema } from '../codes/yard-type';
import { auditFieldsSchema, masterDataListQuerySchema, optionalText, requiredText } from './common';

/**
 * A yard: somewhere a container is held or returned. Its `yardType` decides
 * which shipment step may name it — see `YardType`.
 */
export const yardSchema = auditFieldsSchema.extend({
  id: z.string(),
  yardType: yardTypeSchema,
  name: z.string(),
  address: z.string().nullable(),
  remarks: z.string().nullable(),
  isActive: z.boolean(),
});

export type Yard = z.infer<typeof yardSchema>;

export const createYardSchema = z.object({
  yardType: yardTypeSchema,
  name: requiredText(200),
  address: optionalText(500),
  remarks: optionalText(500),
  isActive: z.boolean().default(true),
});

export type CreateYardInput = z.infer<typeof createYardSchema>;

/**
 * The type is correctable like any other field. The service refuses the
 * change once a shipment names the yard — re-typing it then would leave that
 * trip saying its empty went back to a yard that only parks boxes.
 */
export const updateYardSchema = createYardSchema.partial();

export type UpdateYardInput = z.infer<typeof updateYardSchema>;

/** The pickers ask for one type; the directory screen asks for all. */
export const yardListQuerySchema = masterDataListQuerySchema.extend({
  // Query strings arrive as text: coerce, then check membership in the set.
  yardType: z.coerce.number().int().refine(isYardType, 'unknown yard type').optional(),
});

export type YardListQuery = z.infer<typeof yardListQuerySchema>;
