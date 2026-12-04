import { defineCodeSet } from './code-set';

/**
 * Shipment lifecycle. Stored as `shipment.status` SMALLINT.
 *
 * Codes are permanent: never renumber, never reuse, append only.
 *
 * HISTORICAL NOTE. Phase 2 shipped this set without PENDING_LIQUIDATION, which
 * gave LIQUIDATED code 5 and CLOSED (now COMPLETED) code 6. Phase 4 renumbered them to the
 * values below, on an explicit decision: the permanence rule exists to stop a
 * renumber silently rewriting the meaning of stored rows, and at that moment
 * the `shipment` table was empty. Nothing was reinterpreted. The rule is back
 * in force now that shipments exist — from here the set is append-only.
 *
 * RETIRED: 5 (PENDING_LIQUIDATION) and 6 (LIQUIDATED). Both restated, as a
 * shipment status, what the trip's liquidation accounts already say — and a
 * trip can carry several accounts, so the copy had to be kept in step from two
 * services that each saw half of it. Where the paperwork stands is now read
 * from the accounts alone (`summariseLiquidations`). Stored rows were moved to
 * DELIVERED by migration `20261106120000_retire_liquidation_shipment_statuses`.
 * NEVER REUSE 5 OR 6: a backup restored from before that migration still holds
 * them, and must fail the check constraint rather than mean something new.
 *
 * 9 (EMPTY_AT_HOLDING_YARD) and 10 (EMPTY_RETURNED) were appended after
 * COMPLETED was allocated but belong BEFORE it in the workflow — the case the
 * sequence below exists for. They are declared here in workflow order so the
 * object reads like the lifecycle; the codes are what is permanent, not the
 * key order.
 */
export const ShipmentStatus = {
  DRAFT: 1,
  DISPATCHED: 2,
  IN_TRANSIT: 3,
  DELIVERED: 4,
  EMPTY_AT_HOLDING_YARD: 9,
  EMPTY_RETURNED: 10,
  COMPLETED: 7,
  CANCELLED: 8,
} as const;

export type ShipmentStatus = (typeof ShipmentStatus)[keyof typeof ShipmentStatus];

const meta = defineCodeSet('ShipmentStatus', ShipmentStatus);

export const SHIPMENT_STATUS_CODES = meta.codes;
export const isShipmentStatus = meta.isValid;
export const shipmentStatusSchema = meta.schema;

export const SHIPMENT_STATUS_LABELS: Readonly<Record<ShipmentStatus, string>> = {
  [ShipmentStatus.DRAFT]: 'Draft',
  [ShipmentStatus.DISPATCHED]: 'Dispatched',
  [ShipmentStatus.IN_TRANSIT]: 'In transit',
  [ShipmentStatus.DELIVERED]: 'Delivered',
  [ShipmentStatus.EMPTY_AT_HOLDING_YARD]: 'Empty at holding yard',
  [ShipmentStatus.EMPTY_RETURNED]: 'Empty returned',
  [ShipmentStatus.COMPLETED]: 'Completed',
  [ShipmentStatus.CANCELLED]: 'Cancelled',
};

/**
 * Explicit progression, because order must never be inferred from the numeric
 * value. Appending a future status in the middle of the workflow would give it
 * a high code while belonging early in this list.
 *
 * CANCELLED IS DELIBERATELY ABSENT: it is a way out of the workflow rather than
 * a step along it, so it has no rank (-1) and `shipmentStatusAtLeast` is false
 * for it against every reference.
 */
export const SHIPMENT_STATUS_SEQUENCE: readonly ShipmentStatus[] = [
  ShipmentStatus.DRAFT,
  ShipmentStatus.DISPATCHED,
  ShipmentStatus.IN_TRANSIT,
  ShipmentStatus.DELIVERED,
  ShipmentStatus.EMPTY_AT_HOLDING_YARD,
  ShipmentStatus.EMPTY_RETURNED,
  ShipmentStatus.COMPLETED,
];

/** Position in the workflow, or -1 if the status is not part of it. */
export function shipmentStatusRank(status: ShipmentStatus): number {
  return SHIPMENT_STATUS_SEQUENCE.indexOf(status);
}

/**
 * True when `candidate` is at or beyond `reference` in the workflow.
 * Use this instead of comparing codes with `>=`.
 */
export function shipmentStatusAtLeast(
  candidate: ShipmentStatus,
  reference: ShipmentStatus,
): boolean {
  return shipmentStatusRank(candidate) >= shipmentStatusRank(reference);
}

/**
 * Transitions a human may ask for, as `from -> to`.
 *
 * AFTER DELIVERY THE EMPTY CONTAINER GOES BACK. DELIVERED moves either to
 * EMPTY_AT_HOLDING_YARD — the empty parked at a holding yard while it waits for
 * a return slot — or straight to EMPTY_RETURNED when it went back directly.
 * The holding yard is optional; the return is not, so there is no longer a
 * path from DELIVERED to COMPLETED. Both name their yard, and the return
 * requires the Equipment Interchange Receipt (EIR) the return yard issued —
 * `ShipmentsService.transition` checks that, because it is a fact about the
 * request rather than about the status.
 *
 * EMPTY_RETURNED -> COMPLETED is requested like the rest, but guarded: closing is
 * refused until every liquidation account is approved and commissions are
 * computed (`ShipmentsService.assertReadyToComplete`). Those are facts about rows,
 * so they are checked there rather than encoded as statuses here.
 *
 * DRAFT -> CANCELLED and DISPATCHED -> CANCELLED are the way out: a booking
 * the client called off, kept on the record rather than removed. Guarded by
 * the rows like completion is — `ShipmentsService.assertReadyToCancel` refuses
 * a trip with any money recorded against it — and terminal like COMPLETED.
 *
 * The workflow only moves forward. Nothing here reopens a shipment, because
 * the money downstream — frozen rates, computed commissions, payout lines —
 * has no defined behaviour on the way back, and inventing one silently would
 * be worse than refusing.
 */
const ALLOWED_MANUAL_TRANSITIONS: Readonly<Record<ShipmentStatus, readonly ShipmentStatus[]>> = {
  [ShipmentStatus.DRAFT]: [ShipmentStatus.DISPATCHED, ShipmentStatus.CANCELLED],
  [ShipmentStatus.DISPATCHED]: [ShipmentStatus.IN_TRANSIT, ShipmentStatus.CANCELLED],
  [ShipmentStatus.IN_TRANSIT]: [ShipmentStatus.DELIVERED],
  [ShipmentStatus.DELIVERED]: [ShipmentStatus.EMPTY_AT_HOLDING_YARD, ShipmentStatus.EMPTY_RETURNED],
  [ShipmentStatus.EMPTY_AT_HOLDING_YARD]: [ShipmentStatus.EMPTY_RETURNED],
  [ShipmentStatus.EMPTY_RETURNED]: [ShipmentStatus.COMPLETED],
  [ShipmentStatus.COMPLETED]: [],
  [ShipmentStatus.CANCELLED]: [],
};

/**
 * Statuses at which the trip's record has stopped for good: COMPLETED, where it
 * ran and was settled, and CANCELLED, where it was called off. Every "closed to
 * writes" rule below is bounded here, so the two terminal states cannot drift
 * apart on what they freeze.
 */
export function isShipmentFinal(status: ShipmentStatus): boolean {
  return status === ShipmentStatus.COMPLETED || status === ShipmentStatus.CANCELLED;
}

/**
 * Statuses from which a trip may be cancelled: before it is on the road. Once
 * IN_TRANSIT it has really run, and a trip that ran is settled or, failing
 * that, removed by an administrator — not cancelled.
 *
 * NOT THE WHOLE RULE: a cancellable trip with money recorded against it is
 * still refused, by `ShipmentsService.assertReadyToCancel`.
 */
export function isShipmentCancellable(status: ShipmentStatus): boolean {
  return isAllowedManualTransition(status, ShipmentStatus.CANCELLED);
}

export function allowedManualTransitions(from: ShipmentStatus): readonly ShipmentStatus[] {
  return ALLOWED_MANUAL_TRANSITIONS[from];
}

export function isAllowedManualTransition(from: ShipmentStatus, to: ShipmentStatus): boolean {
  return ALLOWED_MANUAL_TRANSITIONS[from].includes(to);
}

/**
 * Statuses at which the booking — the rate chain included — is still an
 * ordinary edit.
 *
 * Once a shipment is dispatched the crew is on the road against agreed
 * figures, so the gross rate stops being a draft and becomes a commitment.
 */
export function isRateChainEditable(status: ShipmentStatus): boolean {
  return status === ShipmentStatus.DRAFT;
}

/**
 * Statuses at which an agreed rate may still be CORRECTED.
 *
 * A different question from `isRateChainEditable`, and the pair is the point.
 * That one says when the figure is still a proposal, and dispatch stops it. A
 * broker who confirms a different cut the next morning, or a gross rate typed
 * with a zero missing, is neither a proposal nor a thing the crew being on the
 * road can fix — the rate was simply recorded wrong, and refusing to correct it
 * means the trip's revenue is knowingly false for ever.
 *
 * THE SAME BOUND AS THE CHARGES AGAIN, and the argument that separated them no
 * longer decides it. A rate is not discovered late, so LIQUIDATED once looked
 * like the honest stop: every account had been approved against that figure.
 * What the stop actually produced was a trip whose revenue was known to be
 * wrong and could never be fixed — the approval had been given against a
 * mistyped number, so preserving it preserved the mistake rather than the
 * agreement. Correcting it restates what the broker agreed; COMPLETED is where the
 * trip's record stops for good, and that is now the only status bound.
 *
 * And the harder bound is not here at all — a correction is refused once any
 * commission has been PAID, which is a fact about the payout rather than about
 * the status, so `assertNothingPaid` enforces it and this cannot. That line did
 * not move, and it is what keeps this from being a back door: a correction
 * after liquidation reaches only figures nobody has been paid against.
 *
 * Restricted by role as well, and more narrowly than it used to be: see
 * `CAN_EDIT_RATE_CHAIN`.
 */
export function isRateChainCorrectable(status: ShipmentStatus): boolean {
  return !isShipmentFinal(status);
}

/**
 * Statuses at which the facts that IDENTIFY the trip may still be corrected:
 * the client, the date it ran, the route, the lane and the container number.
 *
 * A THIRD RULE ALONGSIDE THE TWO ABOVE, because it answers a third question.
 * `isRateChainEditable` is about a figure that stops being a proposal at
 * dispatch; `isRateChainCorrectable` is about fixing a figure that was agreed
 * and recorded wrong. These fields are neither — they are transcription of
 * paperwork that mostly arrives AFTER the booking, and the container number in
 * particular is what a client quotes down the phone. A trip filed under the
 * wrong client is one nobody can find, and refusing the correction does not
 * make the record true, it just makes it permanently false.
 *
 * BOUNDED AT COMPLETED, where the trip's record stops for good — the same point as
 * the rate correction above and the charges below, so the three rules now agree
 * on where a trip stops being writable and differ only in WHO and WHAT. It was
 * LIQUIDATED until the rate chain's bound moved, and holding these back would
 * have left the odd state where a liquidated trip's gross could be corrected
 * but the client it was filed under could not. A trip under the wrong client is
 * one nobody can find, and liquidating it does not make it findable.
 *
 * And as with the rate chain, the status is not the only bound: changing the
 * client or the route moves which commission RULE applies (see `ruleMatches`),
 * so those two are additionally refused once a commission has been paid — a
 * fact about the payout that no status can express.
 */
export function areBookingDetailsCorrectable(status: ShipmentStatus): boolean {
  return !isShipmentFinal(status);
}

/**
 * Charges and billable expenses stay open until the trip is COMPLETED.
 *
 * THEY ARE DISCOVERED, NOT AGREED, which used to be what separated them from
 * the two rules above and now only explains why they reached COMPLETED first. Port
 * fees and detention turn up en route, and the invoice for them routinely lands
 * after the liquidation has been approved. Refusing it does not make the trip
 * cheaper — it makes the record false and the client under-invoiced, and there
 * is no later trip to put the charge on, because a charge belongs to this one
 * or to none.
 *
 * WHICH LEAVES THE COMMISSION BASE, and the status was never what protected
 * it. `assertChargesEditable` also refuses once any commission has been PAID,
 * and that is the bound that matters: the cash has left, and the voucher
 * behind it has to keep reconciling. A computed-but-unpaid commission goes
 * stale rather than blocking — `commissionsStale` says so on the shipment, so
 * the recompute is prompted instead of being silently needed.
 *
 * Same bound as a company-paid expense, which reached it first and by the same
 * argument; see `CompanyPaidExpensesService` for why the two are still not one
 * service.
 */
export function areChargesEditable(status: ShipmentStatus): boolean {
  return !isShipmentFinal(status);
}

/**
 * Statuses at which removing a trip is an ORDINARY CORRECTION — the booking
 * form's own undo, available to everybody who may book one.
 *
 * DRAFT ALONE, and the bound is narrower than every other rule in this file
 * because it answers a different question. The three above ask what may still
 * be corrected about a trip that ran; this one asks whether the trip ever
 * happened. A draft has not been dispatched — nothing left the yard against its
 * figures and nobody is on the road holding paperwork that names it — so it is
 * a booking somebody typed, and a booking typed twice or against the wrong
 * client is the whole case this exists for.
 *
 * NOT A CEILING ON REMOVAL, which is the thing to read carefully: an
 * ADMINISTRATOR may remove a trip at any status, and this predicate has nothing
 * to say about that path. What it draws is the line between the two — below it
 * removal is dispatch correcting its own typing, above it an intervention by
 * the one role that answers for the record as a whole. Hence the name: this is
 * the DISPATCH half. See `CAN_REMOVE_DRAFT_SHIPMENTS` and
 * `CAN_REMOVE_ANY_SHIPMENT` for who each half is.
 *
 * NEITHER HALF IS THE WHOLE RULE, and neither can be. Dispatch is additionally
 * refused a draft that already carries a charge, a payment, released cash or an
 * adjustment; the administrator is refused any trip whose money has actually
 * moved — a paid commission, a paid adjustment, a recovered deduction. Both are
 * facts about rows rather than about status, so `ShipmentsService.remove`
 * enforces them and this predicate stays a statement about the workflow.
 */
export function isShipmentRemovableByDispatch(status: ShipmentStatus): boolean {
  return status === ShipmentStatus.DRAFT;
}
