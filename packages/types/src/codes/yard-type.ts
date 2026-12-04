import { defineCodeSet } from './code-set';

/**
 * What a yard is used for. Stored as `yard.yardType` SMALLINT.
 *
 * One directory with a type rather than a table per kind, so a new kind of yard
 * (a repair yard, a container freight station) is a code appended here and a
 * migration widening the CHECK — not a new table, service and screen.
 *
 * ONE TYPE PER YARD. A depot that both holds and takes back empties is two
 * rows, one per type: the shipment steps pick from one type each, and a row
 * that could be either would let a return be filed against a yard that only
 * parks boxes.
 *
 * Codes are permanent: never renumber, never reuse, append only.
 */
export const YardType = {
  /** Where an empty is parked after delivery while it waits to go back. */
  EMPTY_HOLDING: 1,
  /** Where the shipping line takes the empty back and issues the EIR. */
  EMPTY_RETURN: 2,
} as const;

export type YardType = (typeof YardType)[keyof typeof YardType];

const meta = defineCodeSet('YardType', YardType);

export const YARD_TYPE_CODES = meta.codes;
export const isYardType = meta.isValid;
export const yardTypeSchema = meta.schema;

export const YARD_TYPE_LABELS: Readonly<Record<YardType, string>> = {
  [YardType.EMPTY_HOLDING]: 'Empty holding yard',
  [YardType.EMPTY_RETURN]: 'Empty return yard',
};
