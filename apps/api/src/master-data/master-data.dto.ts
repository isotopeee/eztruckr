import {
  createClientSchema,
  createCommissionRuleSchema,
  createExpenseCategorySchema,
  createPayeeSchema,
  createRouteSchema,
  createStaffSchema,
  createThirdPartySchema,
  createTruckSchema,
  createYardSchema,
  expenseCategoryListQuerySchema,
  masterDataListQuerySchema,
  updateClientSchema,
  updateCommissionRuleSchema,
  updateExpenseCategorySchema,
  updatePayeeSchema,
  updateRouteSchema,
  updateStaffSchema,
  updateThirdPartySchema,
  updateTruckSchema,
  updateYardSchema,
  yardListQuerySchema,
} from '@eztruckr/types';
import { createZodDto } from '../common/create-zod-dto';

/**
 * DTO classes for the master data controllers.
 *
 * Each is nothing but a Nest-visible handle on a schema that already lives in
 * `@eztruckr/types`, so the web app validates a form against the very same
 * rules the API enforces. The global `ZodValidationPipe` strips anything the
 * schema does not declare, which is what stops a request body ever supplying
 * `createdBy`, `deletedAt` or `id`.
 */

export class ListQueryDto extends createZodDto(masterDataListQuerySchema) {}

/**
 * Expense categories take one filter no other master data does: which side of
 * the house is asking. See `ExpenseCategoriesService.list`.
 */
export class ExpenseCategoryListQueryDto extends createZodDto(expenseCategoryListQuerySchema) {}

export class CreateTruckDto extends createZodDto(createTruckSchema) {}
export class UpdateTruckDto extends createZodDto(updateTruckSchema) {}

export class CreateStaffDto extends createZodDto(createStaffSchema) {}
export class UpdateStaffDto extends createZodDto(updateStaffSchema) {}

export class CreateClientDto extends createZodDto(createClientSchema) {}
export class UpdateClientDto extends createZodDto(updateClientSchema) {}

export class CreateThirdPartyDto extends createZodDto(createThirdPartySchema) {}
export class UpdateThirdPartyDto extends createZodDto(updateThirdPartySchema) {}

export class CreatePayeeDto extends createZodDto(createPayeeSchema) {}
export class UpdatePayeeDto extends createZodDto(updatePayeeSchema) {}

export class CreateRouteDto extends createZodDto(createRouteSchema) {}
export class UpdateRouteDto extends createZodDto(updateRouteSchema) {}

/** Every kind of yard is one table; the list takes a type filter. */
export class YardListQueryDto extends createZodDto(yardListQuerySchema) {}
export class CreateYardDto extends createZodDto(createYardSchema) {}
export class UpdateYardDto extends createZodDto(updateYardSchema) {}

export class CreateExpenseCategoryDto extends createZodDto(createExpenseCategorySchema) {}
export class UpdateExpenseCategoryDto extends createZodDto(updateExpenseCategorySchema) {}

export class CreateCommissionRuleDto extends createZodDto(createCommissionRuleSchema) {}
export class UpdateCommissionRuleDto extends createZodDto(updateCommissionRuleSchema) {}
