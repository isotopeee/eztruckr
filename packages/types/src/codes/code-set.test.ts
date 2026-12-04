import { describe, expect, it } from 'vitest';
import {
  AdjustmentDirection,
  AllowanceRequestStatus,
  CommissionMethod,
  CrewRole,
  DisbursementMode,
  LIQUIDATION_STATUS_SEQUENCE,
  LiquidationHistoryAction,
  LiquidationStatus,
  PayeeType,
  PayoutRunStatus,
  SettlementStatus,
  ShipmentStatus,
  StaffRole,
  ShipmentDirection,
  UserRole,
  isAllowedLiquidationTransition,
  isCommissionMethod,
  mayHoldTripCashWithoutASlot,
  liquidationStatusAtLeast,
  isImplementedCommissionMethod,
  IMPLEMENTED_COMMISSION_METHODS,
  isShipmentStatus,
  shipmentStatusAtLeast,
  SHIPMENT_STATUS_LABELS,
  USER_ROLE_LABELS,
  COMMISSION_METHOD_LABELS,
  YardType,
} from './index';

/**
 * These assertions are the guarantee that codes never move.
 *
 * A stored row holds the number, not the name, so renumbering silently
 * rewrites history: every shipment that was DELIVERED would become something
 * else. If one of these fails, the fix is almost never to update the
 * expectation — it is to restore the original value and append instead.
 */
describe('code sets are permanent', () => {
  /**
   * Renumbered once, in Phase 4, by explicit decision.
   *
   * PENDING_LIQUIDATION was specified from the start and omitted in Phase 2,
   * which left LIQUIDATED on 5 and CLOSED (now COMPLETED) on 6. They moved to 6 and 7 while
   * the `shipment` table was still empty, so no stored row changed meaning —
   * which is the only circumstance in which the rule above does not apply.
   * Shipments exist now, so this map is frozen for good.
   *
   * 5 and 6 (PENDING_LIQUIDATION, LIQUIDATED) were later RETIRED — removed
   * with their rows migrated to DELIVERED, not renumbered. The gap is the
   * point: COMPLETED stays 7, and nothing may ever take 5 or 6.
   */
  it('pins every YardType code', () => {
    expect(YardType).toEqual({ EMPTY_HOLDING: 1, EMPTY_RETURN: 2 });
  });

  it('pins every ShipmentStatus code', () => {
    expect(ShipmentStatus).toEqual({
      DRAFT: 1,
      DISPATCHED: 2,
      IN_TRANSIT: 3,
      DELIVERED: 4,
      EMPTY_AT_HOLDING_YARD: 9,
      EMPTY_RETURNED: 10,
      COMPLETED: 7,
      CANCELLED: 8,
    });
  });

  /**
   * Renumbered once, in Phase 5, by explicit decision — the second and last
   * exercise of the empty-table window.
   *
   * The set shipped in Phase 2 as SUBMITTED 1 / APPROVED 2 / FINALIZED 3,
   * before the PENDING -> SUBMITTED -> APPROVED lifecycle was specified. Phase 5
   * appended PENDING at 4, then renumbered to the natural order on the user's
   * instruction, remapping the development rows explicitly in migration
   * `20260813030000_renumber_liquidation_status` so nothing was reinterpreted.
   *
   * Liquidations exist now. If this assertion ever fails again, the fix is
   * almost never to update the expectation — it is to restore these values and
   * append instead.
   */
  it('pins every LiquidationStatus code', () => {
    expect(LiquidationStatus).toEqual({ PENDING: 1, SUBMITTED: 2, APPROVED: 3 });
  });

  it('pins every LiquidationHistoryAction code', () => {
    expect(LiquidationHistoryAction).toEqual({ SUBMITTED: 1, RETURNED: 2 });
  });

  it('pins every AllowanceRequestStatus code', () => {
    expect(AllowanceRequestStatus).toEqual({ PENDING: 1, APPROVED: 2, DECLINED: 3 });
  });

  it('pins every DisbursementMode code', () => {
    expect(DisbursementMode).toEqual({ CASH: 1, BANK_TRANSFER: 2, EWALLET: 3 });
  });

  it('pins every SettlementStatus code', () => {
    expect(SettlementStatus).toEqual({ OUTSTANDING: 1, SETTLED: 2, CARRIED_TO_PAYOUT: 3 });
  });

  it('pins every CrewRole code', () => {
    expect(CrewRole).toEqual({ DRIVER: 1, HELPER: 2 });
  });

  /**
   * The superset CrewRole is carved out of. They share a numbering on purpose —
   * `CrewRole` is derived from this — so a value here is a value there, and 3
   * and 4 are the ones that deliberately have no crew meaning.
   */
  it('pins every StaffRole code', () => {
    expect(StaffRole).toEqual({ DRIVER: 1, HELPER: 2, DISPATCH_MANAGER: 3, DISPATCHER: 4 });
    expect(CrewRole.DRIVER).toBe(StaffRole.DRIVER);
    expect(CrewRole.HELPER).toBe(StaffRole.HELPER);
  });

  /**
   * The two office roles hold a trip's cash without ever appearing in a slot on
   * it, which is what `mayHoldTripCashWithoutASlot` exists to say. Pinned here
   * because widening it is how somebody with no connection to a trip becomes
   * answerable for its money, and the predicate reads as a formality until you
   * know that.
   */
  it('lets exactly the two office roles hold cash without a crew slot', () => {
    expect(mayHoldTripCashWithoutASlot([StaffRole.DISPATCH_MANAGER])).toBe(true);
    expect(mayHoldTripCashWithoutASlot([StaffRole.DISPATCHER])).toBe(true);
    expect(mayHoldTripCashWithoutASlot([StaffRole.DRIVER, StaffRole.HELPER])).toBe(false);
    expect(mayHoldTripCashWithoutASlot([])).toBe(false);
  });

  it('pins every AdjustmentDirection code', () => {
    expect(AdjustmentDirection).toEqual({ INCREASE: 1, DECREASE: 2 });
  });

  it('pins every ShipmentDirection code', () => {
    expect(ShipmentDirection).toEqual({ IMPORT: 1, EXPORT: 2 });
  });

  it('pins every UserRole code', () => {
    expect(UserRole).toEqual({
      ADMINISTRATOR: 1,
      // 2 was OPERATIONS, retired and never to be reused.
      ACCOUNTING: 3,
      MANAGEMENT: 4,
      CREW: 5,
      // Appended, never renumbered: a dispatch manager dispatches trips and
      // holds their cash floats, which no earlier role combined.
      DISPATCH_MANAGER: 6,
      // Appended: holds a float and proposes a trip's charges; books nothing.
      DISPATCHER: 7,
    });
  });

  /**
   * Code 5 was renamed from TIERED to FORMULA in Phase 4. TIERED was never
   * specified — it was a leftover from a reverted feature — and no rule row
   * ever used it, so only an unused code's meaning changed.
   */
  it('pins every CommissionMethod code', () => {
    expect(CommissionMethod).toEqual({
      PERCENT_OF_BASE: 1,
      FIXED_PER_TRIP: 2,
      FIXED_PER_ROUTE: 3,
      PERCENT_OF_NET_RATE: 4,
      FORMULA: 5,
    });
  });

  it('pins every PayoutRunStatus code', () => {
    expect(PayoutRunStatus).toEqual({ DRAFT: 1, APPROVED: 2, PAID: 3, VOIDED: 4 });
  });

  /**
   * Deliberately has no STAFF member. A payee is external by definition —
   * cash to a crew member is an `Allowance` pointing at `staff`, not a
   * disbursement to a payee — and adding one here would reopen the merge this
   * set exists to prevent.
   */
  it('pins every PayeeType code', () => {
    expect(PayeeType).toEqual({ COMPANY: 1, INDIVIDUAL: 2 });
  });

  it('never reuses a code within a set', () => {
    for (const set of [
      ShipmentStatus,
      LiquidationStatus,
      LiquidationHistoryAction,
      AllowanceRequestStatus,
      DisbursementMode,
      SettlementStatus,
      CrewRole,
      StaffRole,
      AdjustmentDirection,
      ShipmentDirection,
      UserRole,
      CommissionMethod,
      PayoutRunStatus,
      PayeeType,
    ]) {
      const values = Object.values(set);
      expect(new Set(values).size).toBe(values.length);
    }
  });

  it('gives every code a display label', () => {
    // A missing label surfaces as a blank cell in the UI rather than an error,
    // so it is worth asserting rather than trusting the Record type.
    for (const code of Object.values(ShipmentStatus)) {
      expect(SHIPMENT_STATUS_LABELS[code]).toBeTruthy();
    }
    for (const code of Object.values(UserRole)) {
      expect(USER_ROLE_LABELS[code]).toBeTruthy();
    }
    for (const code of Object.values(CommissionMethod)) {
      expect(COMMISSION_METHOD_LABELS[code]).toBeTruthy();
    }
  });
});

describe('code guards', () => {
  it('accepts valid codes and rejects everything else', () => {
    expect(isShipmentStatus(ShipmentStatus.COMPLETED)).toBe(true);
    expect(isShipmentStatus(0)).toBe(false);
    // One past the highest allocated code, so this moves whenever one is
    // appended — which is the point of asserting it at all.
    expect(isShipmentStatus(ShipmentStatus.CANCELLED)).toBe(true);
    expect(isShipmentStatus(ShipmentStatus.EMPTY_RETURNED)).toBe(true);
    expect(isShipmentStatus(11)).toBe(false);
    expect(isShipmentStatus(2.5)).toBe(false);
    expect(isShipmentStatus('2')).toBe(false);
    expect(isShipmentStatus(null)).toBe(false);
    expect(isShipmentStatus(undefined)).toBe(false);
  });
});

describe('order-dependent logic', () => {
  it('compares by workflow position, not by numeric code', () => {
    expect(shipmentStatusAtLeast(ShipmentStatus.COMPLETED, ShipmentStatus.DELIVERED)).toBe(true);
    expect(shipmentStatusAtLeast(ShipmentStatus.IN_TRANSIT, ShipmentStatus.DELIVERED)).toBe(false);
    expect(shipmentStatusAtLeast(ShipmentStatus.DELIVERED, ShipmentStatus.DELIVERED)).toBe(true);
    // Outside the sequence: a cancelled trip is not "at least" anything.
    expect(shipmentStatusAtLeast(ShipmentStatus.CANCELLED, ShipmentStatus.DRAFT)).toBe(false);
    // Appended codes that belong mid-workflow: 9 and 10 sit before 7.
    expect(shipmentStatusAtLeast(ShipmentStatus.EMPTY_RETURNED, ShipmentStatus.DELIVERED)).toBe(
      true,
    );
    expect(shipmentStatusAtLeast(ShipmentStatus.EMPTY_RETURNED, ShipmentStatus.COMPLETED)).toBe(
      false,
    );
  });

  it('keeps the retired liquidation codes out of the set', () => {
    // 5 and 6 were PENDING_LIQUIDATION and LIQUIDATED. Retired, never reused.
    expect(isShipmentStatus(5)).toBe(false);
    expect(isShipmentStatus(6)).toBe(false);
  });

  it('does not depend on codes being contiguous or monotonic', () => {
    // Rank comes from the declared sequence, so a status appended later with a
    // high code would still sort by its position in the workflow.
    const ranks = [
      ShipmentStatus.DRAFT,
      ShipmentStatus.DISPATCHED,
      ShipmentStatus.IN_TRANSIT,
      ShipmentStatus.DELIVERED,
      ShipmentStatus.COMPLETED,
    ].map((status, index) => ({ status, index }));

    for (const { status, index } of ranks) {
      for (const other of ranks) {
        expect(shipmentStatusAtLeast(status, other.status)).toBe(index >= other.index);
      }
    }
  });
});

describe('LiquidationStatus', () => {
  /**
   * Rank comes from the declared sequence, not from the code.
   *
   * The two happen to agree for this set today, which is exactly why the
   * assertion is worth keeping: a status appended later — a fourth stage at
   * code 4, say — would still have to sort by its position in the workflow, and
   * a `>=` on the number would be the thing that silently stopped working.
   */
  it('orders by workflow position, not by numeric code', () => {
    expect(liquidationStatusAtLeast(LiquidationStatus.APPROVED, LiquidationStatus.PENDING)).toBe(
      true,
    );
    expect(liquidationStatusAtLeast(LiquidationStatus.PENDING, LiquidationStatus.APPROVED)).toBe(
      false,
    );
    expect(liquidationStatusAtLeast(LiquidationStatus.SUBMITTED, LiquidationStatus.PENDING)).toBe(
      true,
    );

    expect(LIQUIDATION_STATUS_SEQUENCE).toEqual([
      LiquidationStatus.PENDING,
      LiquidationStatus.SUBMITTED,
      LiquidationStatus.APPROVED,
    ]);
  });

  it('allows exactly the four specified moves', () => {
    const { PENDING, SUBMITTED, APPROVED } = LiquidationStatus;

    expect(isAllowedLiquidationTransition(PENDING, SUBMITTED)).toBe(true);
    expect(isAllowedLiquidationTransition(SUBMITTED, APPROVED)).toBe(true);
    // Returning and reversing are the two backward moves the brief specifies.
    expect(isAllowedLiquidationTransition(SUBMITTED, PENDING)).toBe(true);
    expect(isAllowedLiquidationTransition(APPROVED, SUBMITTED)).toBe(true);

    // Approving work the crew never submitted skips the only step at which
    // they assert the figures are theirs.
    expect(isAllowedLiquidationTransition(PENDING, APPROVED)).toBe(false);
    expect(isAllowedLiquidationTransition(APPROVED, PENDING)).toBe(false);
  });
});

describe('CommissionMethod', () => {
  it('implements every allocated method as of Phase 4', () => {
    // Code 5 briefly held a TIERED method no specification asked for, left
    // over from a reverted feature. It is FORMULA, which the brief always
    // named there, and all five now have strategies.
    for (const method of Object.values(CommissionMethod)) {
      expect(isCommissionMethod(method)).toBe(true);
      expect(isImplementedCommissionMethod(method)).toBe(true);
    }

    expect(CommissionMethod.FORMULA).toBe(5);
  });

  it('keeps the check available for a future reserved code', () => {
    // The DB CHECK guards the code set, not the feature set, so a code can be
    // appended before its strategy exists. Refusing it stays the service
    // layer's job, via this list.
    expect(IMPLEMENTED_COMMISSION_METHODS).toHaveLength(Object.values(CommissionMethod).length);
  });
});
