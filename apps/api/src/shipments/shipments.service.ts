import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, withDeleted } from '@eztruckr/db';
import {
  YARD_TYPE_LABELS,
  YardType,
  allowedManualTransitions,
  AllowanceRequestStatus,
  areBookingDetailsCorrectable,
  areChargesEditable,
  CrewRole,
  draftOnlyFieldsIn,
  hasBrokerForTpc,
  hasUnambiguousTpc,
  isAllowedManualTransition,
  isPaymentMethod,
  isPaymentVerificationStatus,
  isRateChainCorrectable,
  isRateChainEditable,
  isShipmentFinal,
  isShipmentRemovableByDispatch,
  isShipmentStatus,
  isShipmentDirection,
  liquidationAccountLabel,
  LiquidationStatus,
  money,
  nextShipmentNumber,
  NO_LIQUIDATION,
  PaymentVerificationStatus,
  SAME_PERSON_BOTH_SLOTS_MESSAGE,
  SHIPMENT_STATUS_LABELS,
  ShipmentStatus,
  shipmentNumberDatePart,
  shipmentStatusAtLeast,
  sum,
  summariseLiquidations,
  toDecimalString,
  TPC_EXCLUSIVE_MESSAGE,
  TPC_WITHOUT_BROKER_MESSAGE,
  type AssignCrewInput,
  type AssignTruckInput,
  type CreateShipmentInput,
  type GasRateContext,
  type MarkThirdPartyCommissionPaidInput,
  type Page,
  type ReturnClientPaymentInput,
  type SetGasRateOverrideInput,
  type Shipment,
  type ShipmentLiquidationFilter,
  type ShipmentLiquidationSummary,
  type ShipmentListQuery,
  type ShipmentSortField,
  type SortDirection,
  type TransitionShipmentInput,
  type UpdateRateChainInput,
  type UpdateShipmentInput,
  type UserRole,
} from '@eztruckr/types';
import { CAN_REMOVE_ANY_SHIPMENT, CAN_VERIFY_THIRD_PARTY_PAYMENT } from '../auth/role-policy';
import type { RequestUser } from '../auth/request-user';
import { computeRateChain } from '../commission/commission-chain';
import {
  ensureAccountForCustodian,
  ensurePendingLiquidation,
} from '../liquidation/pending-liquidation';
import { PrismaService } from '../prisma/prisma.service';
import { collectReferences, type ReferenceProbe } from '../master-data/removal';
import { auditFields, dateToIso, decimalToString } from '../master-data/serialize';
import { receivablesOf, type Receivable } from './receivables';
import { billedGrossRate, CHARGE_MAY_HAVE_MOVED_BASE, COUNTED_CHARGE } from './shipment-revenue';

/**
 * Shipments: the rate chain, the crew, and the status lifecycle.
 *
 * Commission arithmetic is NOT here. This service owns what a shipment is and
 * what may be changed about it when; `CommissionService` owns what the crew
 * are paid. The line between them is the reason there is exactly one place in
 * the codebase that multiplies a base by a rate.
 */

const SHIPMENT_INCLUDE = {
  client: { select: { name: true } },
  tpcVerifiedByUser: { select: { name: true } },
  thirdParty: { select: { name: true } },
  route: { select: { name: true } },
  truck: { select: { plateNumber: true } },
  driver: { select: { firstName: true, lastName: true } },
  helper: { select: { firstName: true, lastName: true } },
  emptyHoldingYard: { select: { name: true } },
  emptyReturnYard: { select: { name: true } },
  eirReceipt: { select: { fileName: true } },
} satisfies Prisma.ShipmentInclude;

type ShipmentRow = Prisma.ShipmentGetPayload<{ include: typeof SHIPMENT_INCLUDE }>;

/**
 * The list's ordering, as Prisma clauses.
 *
 * SORTED IN THE DATABASE, not in the browser, because the list is paginated:
 * ordering the twenty-five rows already fetched would answer "the largest net
 * rate on this page", which is not a question anybody asks and is indeed the
 * bug that looks most like a working feature.
 *
 * STATUS ORDERS BY `statusRank`, a column Postgres generates from the code:
 * its position in SHIPMENT_STATUS_SEQUENCE. The code itself stopped ascending
 * with the workflow when EMPTY_AT_HOLDING_YARD (9) and EMPTY_RETURNED (10)
 * were appended before COMPLETED (7), and Prisma cannot order by position in a
 * list without dropping to raw SQL. `code-constraints.test.ts` pins the
 * generated CASE to the sequence.
 */
function orderFor(
  sort: ShipmentSortField,
  direction: SortDirection,
): Prisma.ShipmentOrderByWithRelationInput[] {
  // Trips with no container number are the ones the sort has nothing to say
  // about, so they go last whichever way it runs rather than filling the top
  // of a descending list with blanks.
  const blanksLast = { sort: direction, nulls: 'last' } as const;

  const column: Record<ShipmentSortField, Prisma.ShipmentOrderByWithRelationInput> = {
    date: { shipmentDate: direction },
    number: { shipmentNumber: direction },
    // Through the relation: the stored column is a foreign key, which sorts by
    // nothing a reader recognises.
    client: { client: { name: direction } },
    container: { containerNumber: blanksLast },
    netRate: { netRate: direction },
    status: { statusRank: direction },
  };

  // Ties broken on the id, which is a uuidv7 — unique, and minted in creation
  // order. Without it two trips sharing a date could swap places between one
  // page request and the next, so a row would appear twice or not at all.
  return [column[sort], { id: 'desc' }];
}

/**
 * The list's liquidation filter, as a relation filter on the trip's accounts.
 *
 * THE SAME RULE AS THE COLUMN, `summariseLiquidations`: a trip is at its least
 * advanced account. So "Submitted" means some account is submitted and none is
 * still pending, and "Approved" means there is at least one account and every
 * one of them is approved. A filter that disagreed with the column beside it
 * would list trips under a heading their own row contradicts.
 *
 * `deletedAt: null` IS WRITTEN OUT in every clause, because the soft-delete
 * extension filters relation READS (`include` / `select`) but not relation
 * filters in a `where`. Without it a removed PENDING account would hold a
 * trip at "Pending" for ever.
 */
function liquidationFilter(filter: ShipmentLiquidationFilter): Prisma.ShipmentWhereInput {
  const live = { deletedAt: null };

  if (filter === NO_LIQUIDATION) {
    return { liquidations: { none: live } };
  }

  switch (filter) {
    case LiquidationStatus.PENDING:
      return { liquidations: { some: { ...live, status: LiquidationStatus.PENDING } } };
    case LiquidationStatus.SUBMITTED:
      return {
        AND: [
          { liquidations: { some: { ...live, status: LiquidationStatus.SUBMITTED } } },
          { liquidations: { none: { ...live, status: LiquidationStatus.PENDING } } },
        ],
      };
    case LiquidationStatus.APPROVED:
      return {
        AND: [
          { liquidations: { some: live } },
          { liquidations: { none: { ...live, status: { not: LiquidationStatus.APPROVED } } } },
        ],
      };
  }
}

/**
 * How many times a booking will recompute its number before giving up.
 *
 * Each retry costs one round trip and only happens when two bookings land in
 * the same instant, so the ceiling is about bounding a pathological loop rather
 * than about contention: reaching it would mean five consecutive collisions,
 * which is a signal worth surfacing rather than retrying through.
 */
const SHIPMENT_NUMBER_ATTEMPTS = 5;

/**
 * A racing booking took the number this one had computed.
 *
 * Narrowed to the shipment-number index specifically. A blanket "was it P2002"
 * would also swallow a genuine duplicate somewhere else in the same statement
 * and retry it forever with the same outcome.
 */
function isShipmentNumberCollision(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') {
    return false;
  }

  // BOTH SPELLINGS, because which one arrives is not ours to decide. The
  // constraint is a raw partial index named `shipment_number_live_key`, but
  // Prisma resolves it back to the model field and reports `shipmentNumber` —
  // and it is the client's business, not this code's, if that ever changes.
  // Matching only the index name silently turned every retry into a 500.
  const detail = `${JSON.stringify(error.meta?.target ?? '')} ${error.message}`;

  return detail.includes('shipmentNumber') || detail.includes('shipment_number');
}

@Injectable()
export class ShipmentsService {
  constructor(private readonly prisma: PrismaService) {}

  private get shipments() {
    return this.prisma.client.shipment;
  }

  async list(query: ShipmentListQuery): Promise<Page<Shipment>> {
    const where: Prisma.ShipmentWhereInput = {
      ...(query.status === undefined ? {} : { status: query.status }),
      ...(query.clientId ? { clientId: query.clientId } : {}),
      // One filter for "trips this person worked", either slot. The crew
      // portal relies on this, so it is scoped server-side by the controller.
      ...(query.staffId ? { OR: [{ driverId: query.staffId }, { helperId: query.staffId }] } : {}),
      ...(query.liquidation === undefined ? {} : liquidationFilter(query.liquidation)),
      ...(query.search
        ? {
            OR: [
              { shipmentNumber: { contains: query.search, mode: 'insensitive' } },
              { origin: { contains: query.search, mode: 'insensitive' } },
              { destination: { contains: query.search, mode: 'insensitive' } },
              // The container number is what a client phones up quoting, so it
              // is searched exactly like the shipment number rather than being
              // a filter of its own.
              { containerNumber: { contains: query.search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const [rows, total] = await Promise.all([
      this.shipments.findMany({
        where,
        include: SHIPMENT_INCLUDE,
        orderBy: orderFor(query.sort, query.direction),
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      }),
      this.shipments.count({ where }),
    ]);

    const [receivables, liquidations] = await Promise.all([
      this.receivablesFor(rows),
      this.liquidationsFor(rows),
    ]);

    return {
      items: rows.map((row) => ({
        ...toShipment(row),
        ...receivables.get(row.id),
        ...liquidations.get(row.id),
      })),
      total,
      page: query.page,
      pageSize: query.pageSize,
    };
  }

  /**
   * What each trip on the page was billed and what is left on it.
   *
   * THREE QUERIES FOR THE WHOLE PAGE, by `IN`, rather than one summary per row:
   * the per-trip route costs three round trips of its own, so a page of
   * twenty-five would have been seventy-five. The same shape, and for the same
   * reason, as `ProfitAndLossService` reading a month of trips.
   *
   * The arithmetic is `receivablesOf`'s, which the payments card's summary also
   * uses — a list that disagreed with the screen one click away would be worse
   * than a list without the columns.
   */
  private async receivablesFor(rows: readonly ShipmentRow[]): Promise<Map<string, Receivable>> {
    const shipmentId = { in: rows.map((row) => row.id) };

    const [billable, additional, payments] = await Promise.all([
      this.prisma.client.billableExpense.findMany({
        where: { shipmentId, ...COUNTED_CHARGE },
        select: { shipmentId: true, amount: true, billedAmount: true, liquidationId: true },
      }),
      this.prisma.client.additionalCharge.findMany({
        where: { shipmentId, ...COUNTED_CHARGE },
        select: { shipmentId: true, amount: true },
      }),
      this.prisma.client.clientPayment.findMany({
        where: { shipmentId },
        select: { shipmentId: true, amount: true, verificationStatus: true },
      }),
    ]);

    const billed = rows.map((row) => ({ id: row.id, grossRate: billedGrossRate(row) }));

    return receivablesOf(billed, billable, additional, payments);
  }

  /**
   * Where each trip on the page stands with its liquidation accounts.
   *
   * One query for the page, by `IN`, like `receivablesFor`. Soft-deleted
   * accounts are left out by the client extension, so a removed account does
   * not hold a trip at "Pending" for ever.
   */
  private async liquidationsFor(
    rows: readonly ShipmentRow[],
  ): Promise<Map<string, ShipmentLiquidationSummary>> {
    const accounts = await this.prisma.client.liquidation.findMany({
      where: { shipmentId: { in: rows.map((row) => row.id) } },
      select: { shipmentId: true, status: true },
    });

    const byShipment = new Map<string, LiquidationStatus[]>();
    for (const account of accounts) {
      const statuses = byShipment.get(account.shipmentId) ?? [];
      statuses.push(account.status as LiquidationStatus);
      byShipment.set(account.shipmentId, statuses);
    }

    return new Map(
      rows.map((row) => [row.id, summariseLiquidations(byShipment.get(row.id) ?? [])]),
    );
  }

  async get(id: string): Promise<Shipment> {
    const [row, commissionsStale, advances] = await Promise.all([
      this.load(id),
      this.isComputationStale(id),
      this.prisma.client.allowance.findMany({
        where: { shipmentId: id },
        select: { amount: true },
      }),
    ]);

    return {
      ...toShipment(row),
      commissionsStale,
      // Summed here rather than stored: the shipment has no allowance column
      // for a second release to overwrite, and that is the point.
      totalAdvanced: toDecimalString(sum(advances.map((row) => row.amount))),
    };
  }

  /**
   * Books a trip, and generates its number.
   *
   * The NUMBER is generated rather than typed — see `shipment-number.ts` for
   * the format and why the date is Manila's. Two people booking at the same
   * moment can compute the same next number, so the partial unique index is
   * the arbiter and a collision is retried rather than reported: the second
   * booker did nothing wrong and should not be shown a constraint name.
   *
   * NO LIQUIDATION IS OPENED HERE, and it used to be. Booking created one with
   * nobody named to it, on the reasoning that a trip starts spending before the
   * office closes it out — true, but the row it produced was an ACCOUNT WITH NO
   * CUSTODIAN, and that is a different thing from a place to record spending.
   * Every trip carried one whether or not anybody ever held its cash; releases
   * landed on it by default, which is how a helper's ferry money ended up on a
   * row that later became the driver's; and an empty unnamed account sat on
   * every draft in the system.
   *
   * An account now arrives when somebody is answerable for one: named to a
   * helper by `assignCrew`, opened by hand for anybody else, and — for a trip
   * that reached delivery with none at all — created unnamed by the backstop in
   * `transition`, which is the one case where the crew genuinely have paperwork
   * and nowhere to put it.
   */
  async create(input: CreateShipmentInput): Promise<Shipment> {
    await this.assertReferencesExist(input);

    const rates = computeRateChain({
      grossRate: input.grossRate,
      tpcRate: input.tpcRate,
      tpcAmount: input.tpcAmount,
    });

    this.assertNetRateIsSane(rates.netRate, rates.grossRate);

    const data = {
      status: ShipmentStatus.DRAFT,
      clientId: input.clientId,
      thirdPartyId: input.thirdPartyId,
      routeId: input.routeId,
      truckId: input.truckId,
      // Omitted rather than passed as null, so the column's own default stands:
      // a booking that says nothing about the date is one made today.
      ...(input.shipmentDate === null ? {} : { shipmentDate: new Date(input.shipmentDate) }),
      origin: input.origin,
      destination: input.destination,
      cargoDescription: input.cargoDescription,
      containerNumber: input.containerNumber,
      shipmentDirection: input.shipmentDirection,
      grossRate: rates.grossRate,
      tpcAmount: rates.tpcAmount,
      netRate: rates.netRate,
      appliedTpcRate: rates.appliedTpcRate,
    };

    for (let attempt = 1; ; attempt += 1) {
      const shipmentNumber = await this.generateShipmentNumber();

      try {
        // A plain create, no longer a transaction: the transaction existed to
        // land the shipment and its liquidation together, and there is no
        // second row to land any more.
        const row = await this.shipments.create({
          data: { ...data, shipmentNumber },
          include: SHIPMENT_INCLUDE,
        });

        return toShipment(row);
      } catch (error) {
        if (attempt >= SHIPMENT_NUMBER_ATTEMPTS || !isShipmentNumberCollision(error)) {
          throw error;
        }
      }
    }
  }

  /**
   * The next number for today, in the company's own timezone.
   *
   * Scans SOFT-DELETED rows too. A number that has been issued is spent: the
   * trip it belonged to may have been removed here, but not from whatever
   * paperwork left the building first, and two trips behind one label is worse
   * than a gap in the sequence.
   */
  private async generateShipmentNumber(): Promise<string> {
    const datePart = shipmentNumberDatePart(new Date());

    const issued = await withDeleted(async () =>
      this.shipments.findMany({
        where: { shipmentNumber: { startsWith: datePart } },
        select: { shipmentNumber: true },
      }),
    );

    return nextShipmentNumber(
      datePart,
      issued.map((row) => row.shipmentNumber),
    );
  }

  /**
   * The booking edit, which is really two edits under one route.
   *
   * THE RATE CHAIN AND WHAT WAS CARRIED still shut at DRAFT: once a shipment
   * is dispatched the crew are on the road against an agreed figure, and the
   * gross rate has stopped being a proposal. Allowing an edit after that would
   * silently move the commission base of work already done.
   *
   * THE FACTS THAT IDENTIFY THE TRIP do not — client, date, route, lane and
   * container number stay correctable until COMPLETED, because they are
   * transcription of paperwork that arrives after the booking rather than terms
   * anybody committed to. See `areBookingDetailsCorrectable` for why that is a
   * third rule rather than a relaxation of the first.
   *
   * SPLIT BY BODY HERE, not by route, and the difference from `updateRateChain`
   * is deliberate: that one is split by route because it carries a NARROWER
   * ROLE LIST, and `RolesGuard` cannot read a payload. Both halves of this one
   * are `CAN_WRITE_SHIPMENTS`, so there is no decision the guard needs to see
   * and a second endpoint would only duplicate every field on this one.
   */
  async update(id: string, input: UpdateShipmentInput): Promise<Shipment> {
    const current = await this.load(id);
    const status = this.statusOf(current);

    if (!areBookingDetailsCorrectable(status)) {
      throw new ConflictException(
        `Shipment ${current.shipmentNumber} is ${SHIPMENT_STATUS_LABELS[status].toLowerCase()}; its record is final and its booking can no longer be corrected.`,
      );
    }

    const draftOnly = draftOnlyFieldsIn(input);

    if (draftOnly.length > 0 && !isRateChainEditable(status)) {
      throw new ConflictException(
        `Shipment ${current.shipmentNumber} is ${SHIPMENT_STATUS_LABELS[status].toLowerCase()}; ${draftOnly.join(', ')} can only be changed while it is a draft. Its client, date, route, lane and container number are still correctable, and the rate chain has a correction of its own.`,
      );
    }

    /**
     * The client and the route are not just labels: `resolveCommissionRule`
     * scopes rules by both, so moving either can hand the crew a different
     * rate. Compared against what is stored rather than merely present, so
     * re-saving an unchanged form is not treated as a change.
     */
    const ruleScopeMoves =
      (input.clientId !== undefined && input.clientId !== current.clientId) ||
      (input.routeId !== undefined && input.routeId !== current.routeId);

    if (ruleScopeMoves) {
      await this.assertNothingPaid(current, 'Changing the client or the route');
    }

    const merged = {
      thirdPartyId: input.thirdPartyId === undefined ? current.thirdPartyId : input.thirdPartyId,
      tpcRate:
        input.tpcRate === undefined ? decimalToString(current.appliedTpcRate) : input.tpcRate,
      tpcAmount: input.tpcAmount,
    };

    if (!hasUnambiguousTpc(merged)) {
      throw badRequest('tpcAmount', TPC_EXCLUSIVE_MESSAGE);
    }

    if (!hasBrokerForTpc(merged)) {
      throw badRequest('thirdPartyId', TPC_WITHOUT_BROKER_MESSAGE);
    }

    await this.assertReferencesExist(input);

    const data: Prisma.ShipmentUncheckedUpdateInput = {};

    // No `shipmentNumber` here, and none in the schema either: it is generated
    // at creation, and a generated identifier anybody can overwrite carries
    // none of the guarantees that made generating it worthwhile.
    if (input.clientId !== undefined) data.clientId = input.clientId;
    if (input.thirdPartyId !== undefined) data.thirdPartyId = input.thirdPartyId;
    if (input.routeId !== undefined) data.routeId = input.routeId;
    if (input.truckId !== undefined) data.truckId = input.truckId;
    if (input.origin !== undefined) data.origin = input.origin;
    if (input.destination !== undefined) data.destination = input.destination;
    if (input.cargoDescription !== undefined) data.cargoDescription = input.cargoDescription;
    if (input.containerNumber !== undefined) data.containerNumber = input.containerNumber;
    if (input.shipmentDirection !== undefined) data.shipmentDirection = input.shipmentDirection;
    // Null is "the schema normalised an absent date", not "clear the date" —
    // the column is NOT NULL, so there is nothing to clear it to.
    if (input.shipmentDate) data.shipmentDate = new Date(input.shipmentDate);

    // Any touch of the rate inputs re-derives the whole chain, so gross, TPC
    // and net can never drift apart into three separately-edited numbers.
    const touchesRates =
      input.grossRate !== undefined || input.tpcRate !== undefined || input.tpcAmount !== undefined;

    if (touchesRates) {
      const rates = computeRateChain({
        grossRate: input.grossRate ?? current.grossRate.toString(),
        tpcRate: merged.tpcRate,
        tpcAmount:
          merged.tpcAmount ?? (merged.tpcRate === null ? current.tpcAmount.toString() : null),
      });

      this.assertNetRateIsSane(rates.netRate, rates.grossRate);
      this.assertCutNotSettled(current, {
        thirdPartyId: merged.thirdPartyId,
        tpcAmount: rates.tpcAmount,
      });

      data.grossRate = rates.grossRate;
      data.tpcAmount = rates.tpcAmount;
      data.netRate = rates.netRate;
      data.appliedTpcRate = rates.appliedTpcRate;
    }

    /**
     * A moved rule scope goes through the same staleness channel a corrected
     * gross does, and for the same reason: the stored commissions were resolved
     * against the old client or route and no longer follow from the shipment
     * beside them. The column is named for the rate chain because that was the
     * only thing that could move it; what it actually records is the instant
     * the commission INPUTS last changed, which this is. The shipment's own
     * `updatedAt` still cannot stand in — correcting a container number moves
     * that, and must not report anybody's pay stale.
     */
    if (ruleScopeMoves) {
      data.rateChainUpdatedAt = new Date();
    }

    return toShipment(
      await this.shipments.update({ where: { id }, data, include: SHIPMENT_INCLUDE }),
    );
  }

  /**
   * Correcting the gross rate or the broker cut after the trip has left DRAFT.
   *
   * SEPARATE FROM `update` because the rule is different in both directions,
   * and collapsing them would break one of the two. `update` is the booking
   * form: every dispatcher may use it, and it closes at DRAFT because origin,
   * cargo and route describe a trip that has not left yet. This is a correction
   * to a figure that was agreed and recorded wrong, it belongs to
   * `CAN_EDIT_RATE_CHAIN` — accounting, not dispatch — and it stays open far
   * longer.
   *
   * WHAT ACTUALLY STOPS IT is not the status, it is `assertNothingPaid` — the
   * same line that governs a late charge, for the same reason. A commission
   * computed but not paid goes STALE and is recomputed; a commission that has
   * been paid names a voucher that has to keep reconciling, and no correction is
   * worth rewriting that. The status bound on top of it now stops only at
   * COMPLETED: approval against a mistyped figure is not a reason to keep the
   * mistype, and every commission the approval covered is caught by the paid
   * check rather than by the status.
   *
   * `rateChainUpdatedAt` is stamped here and nowhere else. Without it a
   * correction after a computation would leave the commissions quietly wrong
   * rather than reported stale — the shipment's own `updatedAt` cannot stand in,
   * because swapping a truck moves it too.
   */
  async updateRateChain(id: string, input: UpdateRateChainInput): Promise<Shipment> {
    const current = await this.load(id);
    const status = this.statusOf(current);

    if (!isRateChainCorrectable(status)) {
      throw new ConflictException(
        `Shipment ${current.shipmentNumber} is ${SHIPMENT_STATUS_LABELS[status].toLowerCase()}; its record is final and its rate chain can no longer be corrected.`,
      );
    }

    await this.assertNothingPaid(current, 'Correcting the rate chain');

    // THE BROKER AND THE CUT MOVE TOGETHER. A cut belongs to the broker it was
    // agreed with, so a swap has to restate it rather than inherit it — the
    // previous broker's ₱5,000 is not this one's, and carrying it over is
    // exactly the kind of invented number this codebase refuses. Clearing the
    // broker needs no restatement: there is nobody left to owe a share to.
    const thirdPartyId =
      input.thirdPartyId === undefined ? current.thirdPartyId : input.thirdPartyId;
    const brokerChanged = thirdPartyId !== current.thirdPartyId;
    const cutRestated = input.tpcRate !== undefined || input.tpcAmount !== undefined;

    if (brokerChanged && thirdPartyId !== null && !cutRestated) {
      throw badRequest(
        'tpcRate',
        'name the cut agreed with the third party you are naming — the previous one’s is not theirs',
      );
    }

    // Which of the two columns carries the deal is what `appliedTpcRate`
    // records: set for a percentage, null for a flat peso figure.
    //
    // A DIRECT CLIENT KEEPS NEITHER, and reading the stored `tpcAmount` back
    // for one is the trap here: it is 0, not null, so carrying it forward turns
    // "no broker, no cut" into "a cut of zero pesos owed to nobody" and the
    // broker check refuses a correction that only touched the gross.
    const agreedRate = decimalToString(current.appliedTpcRate);
    const carriesACut = thirdPartyId !== null;
    const cut = cutRestated
      ? { tpcRate: input.tpcRate ?? null, tpcAmount: input.tpcAmount ?? null }
      : brokerChanged || !carriesACut
        ? { tpcRate: null, tpcAmount: null }
        : {
            tpcRate: agreedRate,
            tpcAmount: agreedRate === null ? current.tpcAmount.toString() : null,
          };

    const merged = { thirdPartyId, ...cut };

    if (!hasUnambiguousTpc(merged)) {
      throw badRequest('tpcAmount', TPC_EXCLUSIVE_MESSAGE);
    }

    if (!hasBrokerForTpc(merged)) {
      throw badRequest('thirdPartyId', TPC_WITHOUT_BROKER_MESSAGE);
    }

    await this.assertReferencesExist({ thirdPartyId: input.thirdPartyId });

    const rates = computeRateChain({
      grossRate: input.grossRate ?? current.grossRate.toString(),
      tpcRate: merged.tpcRate,
      tpcAmount: merged.tpcAmount,
    });

    this.assertNetRateIsSane(rates.netRate, rates.grossRate);
    this.assertCutNotSettled(current, { thirdPartyId, tpcAmount: rates.tpcAmount });

    return toShipment(
      await this.shipments.update({
        where: { id },
        data: {
          thirdPartyId,
          grossRate: rates.grossRate,
          tpcAmount: rates.tpcAmount,
          netRate: rates.netRate,
          appliedTpcRate: rates.appliedTpcRate,
          rateChainUpdatedAt: new Date(),
        },
        include: SHIPMENT_INCLUDE,
      }),
    );
  }

  /**
   * Crew assignment, with the licence check the brief asks for.
   *
   * Both slots move together because they are one decision — assigning them
   * separately would let the same person briefly hold both, and the check for
   * that would have nothing to compare against.
   *
   * NAMING A HELPER OPENS THEIR CASH ACCOUNT, in the same transaction. The trip
   * is booked with one account that nobody is named to, and it becomes the
   * driver's; a helper handed ferry money at the pier had nowhere to put it
   * until an office user noticed and opened one by hand, so it went onto the
   * driver's account instead — the two people's money blended again in the one
   * place the schema was rebuilt to keep apart. See `ensureAccountForCustodian`
   * for why it ensures rather than opens, and why swapping a helper never
   * closes the outgoing one.
   *
   * THE DRIVER GETS NOTHING HERE, deliberately, and the asymmetry is the
   * point rather than an oversight. A helper's cash is the case that had
   * nowhere to go: the driver is who an office user names when they open or
   * claim the trip's account, so a driver's float has always had a home, and
   * opening one automatically beside a hand-made one would give the trip two
   * accounts where the cash is one pile.
   */
  async assignCrew(id: string, input: AssignCrewInput): Promise<Shipment> {
    const current = await this.load(id);
    const status = this.statusOf(current);

    // COMPLETED or CANCELLED, the bound every other correction to a trip
    // shares. Money that has already moved is guarded separately, just below.
    if (isShipmentFinal(status)) {
      throw new ConflictException(
        `Shipment ${current.shipmentNumber} is ${SHIPMENT_STATUS_LABELS[status].toLowerCase()}; its crew can no longer be changed.`,
      );
    }

    // Paid, not merely computed: a recomputation can re-attach unpaid
    // commissions to the corrected crew, but a paid one names someone who has
    // already been handed the money.
    await this.assertNothingPaid(current, 'Changing the crew');

    if (input.driverId !== null && input.driverId === input.helperId) {
      throw badRequest('helperId', SAME_PERSON_BOTH_SLOTS_MESSAGE);
    }

    if (input.driverId) await this.assertEligible(input.driverId, CrewRole.DRIVER);
    if (input.helperId) await this.assertEligible(input.helperId, CrewRole.HELPER);

    return toShipment(
      await this.prisma.client.$transaction(async (tx) => {
        const updated = await tx.shipment.update({
          where: { id },
          data: { driverId: input.driverId, helperId: input.helperId },
          include: SHIPMENT_INCLUDE,
        });

        // Inside the write, so a helper on the trip and an account for them are
        // one fact rather than two that can disagree. Nothing to do when the
        // slot is being cleared: the account of whoever was in it stays.
        if (input.helperId !== null) {
          await ensureAccountForCustodian(tx, id, input.helperId);
        }

        return updated;
      }),
    );
  }

  /**
   * Assigns the truck, or clears it.
   *
   * THE RULE IS DELIBERATELY LOOSER THAN THE CREW'S, and the difference is the
   * money. A crew member cannot be swapped once a commission has been paid,
   * because the voucher names them. A truck is paid nothing and appears nowhere
   * in the commission chain, so the only thing that should stop the record
   * being corrected is the trip being closed for good — and a truck that broke
   * down and was swapped at a roadside is exactly the correction this has to
   * allow. Reaching for `assertNothingPaid` here would be copying a guard
   * without its reason.
   *
   * Clearing is refused once the trip has been dispatched: a shipment on the
   * road with no truck against it is not a state anybody can act on, and
   * dispatch already asserted there was one.
   */
  async assignTruck(id: string, input: AssignTruckInput): Promise<Shipment> {
    const current = await this.load(id);
    const status = this.statusOf(current);

    if (isShipmentFinal(status)) {
      throw new ConflictException(
        `Shipment ${current.shipmentNumber} is ${SHIPMENT_STATUS_LABELS[status].toLowerCase()}; the truck on it is now part of the record.`,
      );
    }

    if (input.truckId === null && shipmentStatusAtLeast(status, ShipmentStatus.DISPATCHED)) {
      throw badRequest(
        'truckId',
        `Shipment ${current.shipmentNumber} has already been dispatched, so it cannot be left without a truck. Assign a different one instead.`,
      );
    }

    if (input.truckId !== null) {
      await this.assertTruckAssignable(input.truckId, current.truckId);
    }

    return toShipment(
      await this.shipments.update({
        where: { id },
        data: { truckId: input.truckId },
        include: SHIPMENT_INCLUDE,
      }),
    );
  }

  /**
   * Moves the shipment along its lifecycle.
   *
   * What is asked for is what is stored. Where a delivered trip's paperwork
   * stands is read from its liquidation accounts, not from this status.
   */
  async transition(id: string, input: TransitionShipmentInput): Promise<Shipment> {
    const current = await this.load(id);
    const from = this.statusOf(current);

    if (!isAllowedManualTransition(from, input.to)) {
      const allowed = allowedManualTransitions(from)
        .map((status) => SHIPMENT_STATUS_LABELS[status])
        .join(', ');

      throw new ConflictException(
        allowed.length > 0
          ? `A ${SHIPMENT_STATUS_LABELS[from].toLowerCase()} shipment can only move to: ${allowed}.`
          : this.explainDeadEnd(from, current.shipmentNumber),
      );
    }

    const occurredAt = input.occurredAt === null ? new Date() : new Date(input.occurredAt);
    const data: Prisma.ShipmentUncheckedUpdateInput = { status: input.to };

    if (input.to === ShipmentStatus.DISPATCHED) {
      this.assertReadyToDispatch(current);
      data.dispatchedAt = occurredAt;
    }

    if (input.to === ShipmentStatus.DELIVERED) {
      data.deliveredAt = occurredAt;
    }

    if (input.to === ShipmentStatus.EMPTY_AT_HOLDING_YARD) {
      data.emptyHoldingYardId = await this.liveYard(YardType.EMPTY_HOLDING, input.yardId ?? null);
      data.emptyAtHoldingYardAt = occurredAt;
    }

    if (input.to === ShipmentStatus.EMPTY_RETURNED) {
      data.emptyReturnYardId = await this.liveYard(YardType.EMPTY_RETURN, input.yardId ?? null);
      data.eirReceiptId = await this.unattachedEir(input.eirReceiptId ?? null, id);
      data.emptyReturnedAt = occurredAt;
    }

    if (input.to === ShipmentStatus.COMPLETED) {
      await this.assertReadyToComplete(current);
      data.closedAt = occurredAt;
    }

    if (input.to === ShipmentStatus.CANCELLED) {
      await this.assertReadyToCancel(current);
      data.cancelledAt = occurredAt;
    }

    const row = await this.prisma.client.$transaction(async (tx) => {
      const updated = await tx.shipment.update({ where: { id }, data, include: SHIPMENT_INCLUDE });

      // The empty cash account a helper's assignment opens is the one row a
      // cancellable trip may still carry — `assertReadyToCancel` has refused
      // everything else. Left live it would sit in accounting's queue for ever,
      // on a trip that will never hand out cash, so it goes with the trip's
      // cancellation the same way it goes with a draft's removal.
      if (input.to === ShipmentStatus.CANCELLED) {
        const accounts = await tx.liquidation.findMany({
          where: { shipmentId: id },
          select: { id: true },
        });
        const liquidationId = { in: accounts.map((account) => account.id) };

        await tx.liquidationHistory.softDelete({ liquidationId });
        await tx.liquidation.softDelete({ shipmentId: id });
      }

      // THE LAST RESORT, and on most trips it does nothing. A trip reaching
      // delivery has usually been given accounts already — named to the helper
      // when the crew were assigned, opened by hand for whoever else held cash
      // — and this call finds one and returns. What it catches is the trip that
      // got here with NONE: the crew have receipts in their hands and nowhere
      // to file them, and an unnamed account somebody can be named to beats
      // refusing the paperwork. Booking deliberately opens nothing, so this is
      // the only automatic unnamed account left in the system.
      if (input.to === ShipmentStatus.DELIVERED) {
        await ensurePendingLiquidation(tx, id);
      }

      return updated;
    });

    return toShipment(row);
  }

  /**
   * Records a per-shipment gas deduction rate, or clears it.
   *
   * Writes the INPUT column only. `appliedGasDeductionRate` is an output and
   * belongs to the engine — setting an override does not retroactively change
   * what an earlier computation used, and the shipment will report itself
   * stale until somebody recomputes.
   *
   * A null rate clears the override and the reason together; the schema
   * refuses either one alone, and a CHECK backs that up in the database.
   */
  async setGasRateOverride(id: string, input: SetGasRateOverrideInput): Promise<Shipment> {
    const current = await this.load(id);

    await this.assertNothingPaid(current, 'Changing the gas deduction rate');

    return toShipment(
      await this.shipments.update({
        where: { id },
        data: {
          gasRateOverride: input.rate,
          gasRateOverrideReason: input.reason,
        },
        include: SHIPMENT_INCLUDE,
      }),
    );
  }

  /**
   * Marks the broker's cut as paid, or corrects how it was paid.
   *
   * Refused on a trip with no cut: there is nobody to have paid. No status
   * gate otherwise — like a client's check, the broker is routinely paid after
   * the trip has closed.
   *
   * WHO WROTE IT DECIDES WHETHER IT NEEDS CHECKING, exactly as on a client
   * payment: accounting's entry is verified on the spot and stamped to them;
   * anybody else's waits UNVERIFIED, which also answers a return. A verified
   * payment is closed to whoever cannot verify one.
   */
  async markThirdPartyCommissionPaid(
    id: string,
    input: MarkThirdPartyCommissionPaidInput,
    user: RequestUser,
  ): Promise<Shipment> {
    const current = await this.load(id);

    if (current.thirdPartyId === null || money(current.tpcAmount).intValue === 0) {
      throw new ConflictException(
        `Shipment ${current.shipmentNumber} has no third-party commission to mark as paid.`,
      );
    }

    // A cancelled trip earned no cut. (Unmarking stays open: it is how a cut
    // recorded by mistake is cleared, and cancelling refuses a paid one anyway.)
    if (this.statusOf(current) === ShipmentStatus.CANCELLED) {
      throw new ConflictException(
        `Shipment ${current.shipmentNumber} was cancelled, so there is no third-party commission to pay on it.`,
      );
    }

    this.assertMayAlterCutPayment(current, user, 'changed');

    return toShipment(
      await this.shipments.update({
        where: { id },
        data: {
          tpcPaidAt: new Date(input.paidAt),
          tpcPaymentMethod: input.paymentMethod,
          tpcReferenceNumber: input.referenceNumber,
          tpcPaymentRemarks: input.remarks,
          ...cutVerificationOnWriteBy(user),
        },
        include: SHIPMENT_INCLUDE,
      }),
    );
  }

  /** Marks the broker's cut as unpaid again, clearing how it was paid. */
  async unmarkThirdPartyCommissionPaid(id: string, user: RequestUser): Promise<Shipment> {
    const current = await this.load(id);

    this.assertMayAlterCutPayment(current, user, 'unmarked');

    return toShipment(
      await this.shipments.update({
        where: { id },
        data: {
          tpcPaidAt: null,
          tpcPaymentMethod: null,
          tpcReferenceNumber: null,
          tpcPaymentRemarks: null,
          tpcVerificationStatus: null,
          tpcVerifiedBy: null,
          tpcVerifiedAt: null,
          tpcVerificationNote: null,
        },
        include: SHIPMENT_INCLUDE,
      }),
    );
  }

  /**
   * Accounting confirming the broker was paid.
   *
   * Re-verifying is refused, as on a client payment: a second stamp would
   * overwrite the first checker's name and date with nothing recording it.
   */
  async verifyThirdPartyCommissionPayment(id: string, user: RequestUser): Promise<Shipment> {
    const current = await this.loadMarkedPaid(id);

    if (current.tpcVerificationStatus === PaymentVerificationStatus.VERIFIED) {
      throw new ConflictException(
        'That payment is already verified. If it is wrong, return it for correction.',
      );
    }

    return toShipment(
      await this.shipments.update({
        where: { id },
        data: {
          tpcVerificationStatus: PaymentVerificationStatus.VERIFIED,
          tpcVerifiedBy: user.id,
          tpcVerifiedAt: new Date(),
          tpcVerificationNote: null,
        },
        include: SHIPMENT_INCLUDE,
      }),
    );
  }

  /** Handing it back for correction, with the reason that makes it actionable. */
  async returnThirdPartyCommissionPayment(
    id: string,
    input: ReturnClientPaymentInput,
    user: RequestUser,
  ): Promise<Shipment> {
    await this.loadMarkedPaid(id);

    return toShipment(
      await this.shipments.update({
        where: { id },
        data: {
          tpcVerificationStatus: PaymentVerificationStatus.RETURNED,
          tpcVerifiedBy: user.id,
          tpcVerifiedAt: new Date(),
          tpcVerificationNote: input.reason,
        },
        include: SHIPMENT_INCLUDE,
      }),
    );
  }

  private async loadMarkedPaid(id: string): Promise<ShipmentRow> {
    const current = await this.load(id);

    if (current.tpcPaidAt === null) {
      throw new ConflictException(
        `The third-party commission on shipment ${current.shipmentNumber} has not been marked paid.`,
      );
    }

    return current;
  }

  private assertMayAlterCutPayment(current: ShipmentRow, user: RequestUser, verb: string): void {
    if (mayVerifyCutPayment(user.role)) return;
    if (current.tpcVerificationStatus !== PaymentVerificationStatus.VERIFIED) return;

    throw new ConflictException(
      `The third-party payment on shipment ${current.shipmentNumber} has been verified by accounting, so it can no longer be ${verb} from this desk. Ask accounting to correct it, or to return it for correction.`,
    );
  }

  /**
   * A cut marked paid is a record of money that left. Changing the broker or
   * the amount underneath it would leave the record describing a payment that
   * no longer matches the deal, and the client's balance moving with it.
   */
  private assertCutNotSettled(
    current: ShipmentRow,
    next: { thirdPartyId: string | null; tpcAmount: string },
  ): void {
    if (current.tpcPaidAt === null) return;

    const moved =
      next.thirdPartyId !== current.thirdPartyId ||
      money(next.tpcAmount).intValue !== money(current.tpcAmount).intValue;

    if (moved) {
      throw new ConflictException(
        `The third-party commission on shipment ${current.shipmentNumber} is marked paid. Unmark it before changing the broker or the cut.`,
      );
    }
  }

  /**
   * Removes a trip: dispatch undoing a booking, or an administrator taking one
   * out of the record.
   *
   * TWO PATHS THROUGH ONE ENDPOINT, and the difference is not how much role
   * somebody has — it is what the removal MEANS. Before dispatch the trip never
   * happened, so removing it is the booking form's undo and belongs to whoever
   * may book one; after it the trip ran, so removing it is an intervention in
   * the record and belongs to the administrator alone. The guard cannot tell
   * them apart because it cannot see the shipment's status, which is why the
   * decision is made here — the same shape as the transition map and the client
   * payment's verification check.
   *
   * A SOFT DELETE EITHER WAY: the row stays, stamped with who removed it and
   * when, and disappears from every list because the client extension filters
   * it. Nothing in this codebase destroys a business row, and a trip is not the
   * place to start.
   *
   * DISPATCH IS BOUNDED BY THE ROWS AS WELL AS THE STATUS, and the second bound
   * is the one that does the work — the same shape as `assertNothingPaid` on
   * the edits above. A draft can already carry released
   * cash, a client's deposit, a rebilled expense or an adjustment to somebody's
   * pay — every one a row that means something on its own — so the probes refuse
   * and name what is in the way. A dispatcher who genuinely needs that trip gone
   * asks an administrator, which is the path below.
   *
   * THE ADMINISTRATOR'S PATH CASCADES rather than refuses, because past DRAFT
   * refusing on the rows would refuse every trip: a delivered trip always has
   * charges, an account, a commission. So the trip's dependants go with it, in
   * one transaction — and that is exactly why this path is one role wide.
   *
   * WHAT NO ROLE CROSSES is money that has actually moved. `assertNothingMoved`
   * refuses a trip whose commission or adjustment has been paid, or whose crew
   * deduction has been recovered from a payout: the vouchers behind those have
   * to keep reconciling, and unlike everything else here that is not a decision
   * about tidiness. The database says the same thing from underneath — see
   * `paid_commission_no_soft_delete` — and this refuses first so the answer is a
   * sentence rather than a constraint name.
   */
  async remove(id: string, actor: RequestUser): Promise<{ removed: true }> {
    const current = await this.load(id);
    const status = this.statusOf(current);
    const mayRemoveAnything = (CAN_REMOVE_ANY_SHIPMENT as readonly UserRole[]).includes(actor.role);

    if (!mayRemoveAnything) {
      if (!isShipmentRemovableByDispatch(status)) {
        throw new ForbiddenException(
          `Shipment ${current.shipmentNumber} is ${SHIPMENT_STATUS_LABELS[status].toLowerCase()}; the trip has left the yard, so removing it now takes its charges, payments and cash accounts with it. An administrator can do that — your role can remove a booking that is still a draft.`,
        );
      }

      const references = await collectReferences(this.removalProbes(id));

      if (references.length > 0) {
        const found = references
          .map((reference) => `${reference.count} ${reference.entity}`)
          .join(', ');

        throw new ConflictException(
          `Shipment ${current.shipmentNumber} has ${found} recorded against it, so it is a trip that has started rather than a booking made in error. Remove those first if they were mistakes too, or ask an administrator to remove the trip.`,
        );
      }
    }

    await this.assertNothingMoved(current);

    await this.softDeleteWithDependants(id);

    return { removed: true };
  }

  /**
   * The trip and everything hanging off it, in one transaction.
   *
   * CHILDREN FIRST, PARENTS AFTER, which buys nothing from the foreign keys —
   * a soft delete is an UPDATE, so no constraint fires either way — and
   * everything from a failure landing halfway: stopping short leaves a trip
   * standing with some of its rows removed, which somebody can look at and
   * unpick, rather than a removed trip whose live charges are still being
   * counted by the P&L.
   *
   * EVERY LIST HERE IS READ DIRECTLY BY SOMETHING. A liquidation account
   * appears in accounting's queue, a client payment in the verification queue,
   * an unpaid commission in the next payout run — none of them reached through
   * the shipment, so none of them filtered by its removal. Leaving one behind
   * would not be untidy, it would be a queue entry pointing at a trip that no
   * longer exists.
   *
   * ON A DRAFT REMOVED BY DISPATCH almost all of it is a no-op: the probes have
   * already established there is nothing to find, and only the empty cash
   * account a helper's assignment opens is actually removed. That account is
   * why the cascade cannot be skipped for drafts — refusing on it would make
   * any trip with a helper on it permanently unremovable.
   */
  private async softDeleteWithDependants(shipmentId: string): Promise<void> {
    await this.prisma.client.$transaction(async (tx) => {
      const accounts = await tx.liquidation.findMany({
        where: { shipmentId },
        select: { id: true },
      });
      const liquidationId = { in: accounts.map((account) => account.id) };

      // The settlement's half: what came back, and any debt carried out of it.
      // The deduction goes with the settlement that created it rather than
      // becoming a free-floating balance nobody can explain — the same pairing
      // `LiquidationService.reverse` makes.
      await tx.crewDeduction.softDelete({ shipmentId });
      await tx.settlement.softDelete({ shipmentId });

      // Crew pay. Both are unpaid by `assertNothingMoved`, so neither names a
      // voucher; a recomputation soft-deletes commissions in exactly this way.
      await tx.commission.softDelete({ shipmentId });
      await tx.adjustment.softDelete({ shipmentId });

      // The accounts' contents, then the accounts.
      await tx.liquidationLine.softDelete({ liquidationId });
      await tx.liquidationHistory.softDelete({ liquidationId });
      await tx.allowance.softDelete({ shipmentId });
      await tx.allowanceRequest.softDelete({ shipmentId });
      await tx.liquidation.softDelete({ shipmentId });

      // The trip's own money, on both sides of the P&L.
      await tx.billableExpense.softDelete({ shipmentId });
      await tx.additionalCharge.softDelete({ shipmentId });
      await tx.companyPaidExpense.softDelete({ shipmentId });
      await tx.clientPayment.softDelete({ shipmentId });

      await tx.shipment.softDelete({ id: shipmentId });
    });
  }

  /**
   * The one refusal no role gets past: cash that has left the building.
   *
   * THREE FACTS, NOT ONE, and they are three because the money leaves by three
   * routes. A commission or an adjustment linked to a payout line is on a
   * voucher somebody has been handed; a recovered crew deduction is a slice
   * already taken out of a later payout. Removing the trip under any of them
   * would leave a voucher naming work the system says never happened.
   *
   * `assertNothingPaid` covers the commissions and is reused rather than
   * restated, so the line that governs a late correction is literally the same
   * line that governs this.
   */
  private async assertNothingMoved(shipment: ShipmentRow): Promise<void> {
    await this.assertNothingPaid(shipment, 'Removing the shipment');

    const [paidAdjustments, recovered] = await Promise.all([
      this.prisma.client.adjustment.count({
        where: { shipmentId: shipment.id, payoutLineId: { not: null } },
      }),
      this.prisma.client.crewDeductionRecovery.count({
        where: { crewDeduction: { shipmentId: shipment.id } },
      }),
    ]);

    if (paidAdjustments > 0) {
      throw new ConflictException(
        `Shipment ${shipment.shipmentNumber} cannot be removed: ${paidAdjustments} of its pay adjustments have already been paid, and the figures behind a payout cannot move.`,
      );
    }

    if (recovered > 0) {
      throw new ConflictException(
        `Shipment ${shipment.shipmentNumber} cannot be removed: a variance from it is being recovered from the crew's pay and ${recovered} slice(s) have already been taken.`,
      );
    }
  }

  /**
   * Everything that would make a trip more than a typing mistake.
   *
   * ONLY EVER ASKED ABOUT A DRAFT, because only dispatch's path consults them —
   * the administrator's cascades instead. That is what makes the omissions
   * below safe rather than lucky.
   *
   * COMMISSIONS, SETTLEMENTS AND CREW DEDUCTIONS ARE DELIBERATELY ABSENT.
   * None can exist before DELIVERED — computing is refused below it,
   * and the other two are made out of an approved liquidation — so on a DRAFT
   * they would be three counts that can only ever return zero. If dispatch is
   * ever let past DRAFT, they are the probes to add, and this comment is where
   * to look.
   *
   * Named the way the screens name them, because the refusal is read by
   * whoever pressed the button.
   */
  private removalProbes(shipmentId: string): readonly ReferenceProbe[] {
    const db = this.prisma.client;

    return [
      {
        entity: 'billable expense(s)',
        count: () => db.billableExpense.count({ where: { shipmentId } }),
      },
      {
        entity: 'additional charge(s)',
        count: () => db.additionalCharge.count({ where: { shipmentId } }),
      },
      {
        entity: 'company-paid expense(s)',
        count: () => db.companyPaidExpense.count({ where: { shipmentId } }),
      },
      {
        entity: 'client payment(s)',
        count: () => db.clientPayment.count({ where: { shipmentId } }),
      },
      {
        entity: 'cash release(s)',
        count: () => db.allowance.count({ where: { shipmentId } }),
      },
      {
        entity: 'allowance request(s)',
        count: () => db.allowanceRequest.count({ where: { shipmentId } }),
      },
      {
        // Through the account rather than the trip, because a line names the
        // account it was claimed against and nothing else. The line's own
        // `deletedAt` is filtered by the extension; the account's cannot be,
        // and does not need to be — an account is refused removal while it
        // still has lines, so a live line under a removed one cannot arise.
        entity: 'claimed expense(s)',
        count: () => db.liquidationLine.count({ where: { liquidation: { shipmentId } } }),
      },
      {
        entity: 'pay adjustment(s)',
        count: () => db.adjustment.count({ where: { shipmentId } }),
      },
    ];
  }

  /**
   * The three rates that matter to this shipment, kept distinct.
   *
   * `effective` is what the next computation WILL use; `frozen` is what the
   * last one DID. They differ whenever the override changed after computing,
   * which is exactly the moment a screen needs to say so rather than showing
   * one number and hoping it is the right one.
   */
  async gasRateContext(id: string): Promise<GasRateContext> {
    const shipment = await this.load(id);
    const setting = await this.prisma.client.systemSetting.findFirst({
      where: { id: 'singleton' },
      select: { gasExpenseDeductionRate: true },
    });

    const systemDefault = setting?.gasExpenseDeductionRate.toString() ?? '0.2500';
    const override = decimalToString(shipment.gasRateOverride);

    return {
      systemDefault,
      override,
      reason: shipment.gasRateOverrideReason,
      isOverride: override !== null,
      effective: override ?? systemDefault,
      frozen: decimalToString(shipment.appliedGasDeductionRate),
    };
  }

  // -------------------------------------------------------------------------

  async load(id: string): Promise<ShipmentRow> {
    const row = await this.shipments.findFirst({ where: { id }, include: SHIPMENT_INCLUDE });

    if (!row) {
      throw new NotFoundException(`No shipment with id ${id}`);
    }

    return row;
  }

  statusOf(row: { id: string; status: number }): ShipmentStatus {
    if (!isShipmentStatus(row.status)) {
      throw new Error(`Shipment ${row.id} has an unrecognised status code ${row.status}`);
    }

    return row.status;
  }

  /**
   * Charges stay open until the trip closes, and are refused outright once a
   * commission has been paid. Used by the charge services.
   */
  async assertChargesEditable(shipmentId: string): Promise<ShipmentRow> {
    const shipment = await this.load(shipmentId);
    const status = this.statusOf(shipment);

    if (!areChargesEditable(status)) {
      // Interpolated rather than written out, because the predicate names the
      // statuses and this should not hold a second opinion about which they
      // are. Today it can only read "closed".
      throw new ConflictException(
        `Shipment ${shipment.shipmentNumber} is ${SHIPMENT_STATUS_LABELS[status].toLowerCase()}; its charges are now part of the record.`,
      );
    }

    await this.assertNothingPaid(shipment, 'Adding or changing a charge');

    return shipment;
  }

  /**
   * The line that actually matters for money already committed.
   *
   * Not "have commissions been computed" — that would be a dead end, since a
   * charge discovered late is precisely the thing a recomputation exists to
   * absorb, and locking charges at computation would leave the user unable to
   * fix the charge OR to make the recomputation say anything different. What
   * cannot move is a commission that has been PAID: the cash has left, and the
   * voucher behind it has to keep reconciling.
   *
   * A computed-but-unpaid commission goes stale instead of blocking, and
   * `commissionsStale` on the shipment says so, so the recompute is prompted
   * rather than silently needed.
   */
  private async assertNothingPaid(shipment: ShipmentRow, action: string): Promise<void> {
    const paid = await this.prisma.client.commission.count({
      where: { shipmentId: shipment.id, payoutLineId: { not: null } },
    });

    if (paid > 0) {
      throw new ConflictException(
        `${action} is not possible on shipment ${shipment.shipmentNumber}: ${paid} of its commissions have already been paid, and the figures behind a payout cannot move.`,
      );
    }
  }

  /**
   * True when the stored commission chain predates the figures it is supposed
   * to be derived from.
   *
   * Derived rather than stored: a `stale` column would be one more thing that
   * can be wrong, whereas comparing timestamps cannot disagree with the rows
   * it is comparing.
   *
   * THE RATE CHAIN COUNTS TOO, and did not have to until it became correctable
   * — it was frozen at dispatch, so no computation could fall behind it. A
   * corrected gross moves the base for every crew member on the trip, which is
   * precisely what this flag exists to announce. A corrected CLIENT OR ROUTE
   * stamps the same column, because it re-scopes which commission rule applies
   * and so falsifies a computation just as thoroughly.
   */
  async isComputationStale(shipmentId: string): Promise<boolean> {
    const shipment = await this.load(shipmentId);

    // Short-circuited before the queries, not merely inside the predicate: a
    // trip whose commissions were never computed cannot have fallen behind
    // anything, and asking two tables about it is two round trips for an
    // answer already known.
    if (shipment.commissionsComputedAt === null) {
      return false;
    }

    const computedAt = shipment.commissionsComputedAt;

    const [expense, charge] = await Promise.all([
      this.prisma.client.billableExpense.findFirst({
        where: { shipmentId, updatedAt: { gt: computedAt }, ...CHARGE_MAY_HAVE_MOVED_BASE },
        select: { id: true },
      }),
      this.prisma.client.additionalCharge.findFirst({
        where: { shipmentId, updatedAt: { gt: computedAt }, ...CHARGE_MAY_HAVE_MOVED_BASE },
        select: { id: true },
      }),
    ]);

    return computationIsStale({
      commissionsComputedAt: computedAt,
      rateChainUpdatedAt: shipment.rateChainUpdatedAt,
      chargesChangedSince: expense !== null || charge !== null,
    });
  }

  /**
   * The yard an empty-container step names: it must exist, be of the type the
   * step takes, and still be offered. A deactivated yard stays valid on the
   * trips that already name it — that is what deactivating instead of deleting
   * is for — but is not one to record a new movement against.
   *
   * THE TYPE IS CHECKED HERE because nothing else can: both shipment columns
   * point at the one `yard` table, and a foreign key cannot see `yardType`.
   */
  private async liveYard(type: YardType, yardId: string | null): Promise<string> {
    const noun = YARD_TYPE_LABELS[type].toLowerCase();
    const refuse = (message: string) =>
      new BadRequestException({
        message: 'Validation failed',
        errors: [{ path: 'yardId', message }],
      });

    if (yardId === null) {
      throw refuse(`Name the ${noun}.`);
    }

    const yard = await this.prisma.client.yard.findFirst({ where: { id: yardId } });

    if (!yard) {
      throw refuse(`No yard with id ${yardId}`);
    }

    if (yard.yardType !== type) {
      throw refuse(`${yard.name} is not an ${noun}.`);
    }

    if (!yard.isActive) {
      throw refuse(`${yard.name} is no longer an active ${noun}.`);
    }

    return yard.id;
  }

  /**
   * The EIR for a return: an uploaded receipt that no OTHER trip already
   * names. Checked rather than trusted, exactly as `ReceiptsService.assertExists`
   * checks a line's receipt — without it, one trip's EIR could be quoted as
   * another's proof, and the return of the second box would rest on paper
   * that says nothing about it.
   */
  private async unattachedEir(receiptId: string | null, shipmentId: string): Promise<string> {
    const refuse = (message: string) =>
      new BadRequestException({
        message: 'Validation failed',
        errors: [{ path: 'eirReceiptId', message }],
      });

    if (receiptId === null) {
      throw refuse('Upload the Equipment Interchange Receipt (EIR) to record the return.');
    }

    const receipt = await this.prisma.client.receipt.findFirst({
      where: { id: receiptId },
      select: { id: true },
    });

    if (!receipt) {
      throw refuse(`No receipt with id ${receiptId}`);
    }

    const elsewhere = await withDeleted(() =>
      this.shipments.count({ where: { eirReceiptId: receiptId, id: { not: shipmentId } } }),
    );

    if (elsewhere > 0) {
      throw refuse('That file is already the EIR of another shipment. Upload this trip’s own.');
    }

    return receipt.id;
  }

  private explainDeadEnd(from: ShipmentStatus, shipmentNumber: string): string {
    if (from === ShipmentStatus.COMPLETED) {
      return `Shipment ${shipmentNumber} is completed. The workflow does not run backwards, because the frozen rates and computed commissions behind it have no defined behaviour in reverse.`;
    }

    if (from === ShipmentStatus.CANCELLED) {
      return `Shipment ${shipmentNumber} was cancelled. A cancellation is final — book a new shipment if the trip is back on.`;
    }

    return `Shipment ${shipmentNumber} cannot be moved from ${SHIPMENT_STATUS_LABELS[from].toLowerCase()}.`;
  }

  /**
   * Dispatch is the point of no return for the rate chain, so it is where the
   * shipment has to be complete: someone driving it, in something to drive.
   */
  private assertReadyToDispatch(shipment: ShipmentRow): void {
    if (!shipment.driverId) {
      throw new ConflictException(
        `Shipment ${shipment.shipmentNumber} has no driver assigned and cannot be dispatched.`,
      );
    }

    if (!shipment.truckId) {
      throw new ConflictException(
        `Shipment ${shipment.shipmentNumber} has no truck assigned and cannot be dispatched.`,
      );
    }
  }

  /**
   * A trip may be cancelled only while nothing has been recorded against it.
   *
   * THE SAME PROBES AS DISPATCH'S REMOVAL, and for the same reason: a charge, a
   * client payment, released cash, an open ask or a pay adjustment each means
   * something on its own, and a cancelled trip has no defined place for any of
   * them — no P&L period counts it, no liquidation closes it. So the refusal
   * names what is in the way and somebody clears it first, deliberately, rather
   * than the cancellation sweeping it out of sight.
   *
   * The broker's cut is the one payment that lives on the shipment row rather
   * than in a table of its own, so it is asked about here directly.
   *
   * Commissions, settlements and crew deductions are not probed: none can exist
   * before DELIVERED, and `isShipmentCancellable` stops at DISPATCHED.
   */
  private async assertReadyToCancel(shipment: ShipmentRow): Promise<void> {
    const references = await collectReferences(this.removalProbes(shipment.id));

    if (shipment.tpcPaidAt !== null) {
      references.push({ entity: 'third-party commission payment', count: 1 });
    }

    if (references.length > 0) {
      const found = references
        .map((reference) => `${reference.count} ${reference.entity}`)
        .join(', ');

      throw new ConflictException(
        `Shipment ${shipment.shipmentNumber} has ${found} recorded against it. Remove or settle those before cancelling the trip — a cancelled trip can no longer account for them.`,
      );
    }
  }

  /**
   * The guard rail from the brief: a shipment cannot close until the allowance
   * is liquidated and commissions are computed.
   *
   * Both halves are checked here, from the rows. There is no longer a
   * LIQUIDATED status standing in for either: a delivered trip goes straight
   * to closed, and this guard is the whole of what stands between them.
   */
  private async assertReadyToComplete(shipment: ShipmentRow): Promise<void> {
    if (shipment.commissionsComputedAt === null) {
      throw new ConflictException(
        `Shipment ${shipment.shipmentNumber} has no computed commissions, so completing it would strand the crew's pay.`,
      );
    }

    // A trip can carry an undecided ask and no advances at all. Closing on top of one strands it in accounting's queue forever:
    // approving it afterwards is refused by the closed shipment, and nothing
    // else clears it. Deciding is one click, and declining is a decision.
    const undecided = await this.prisma.client.allowanceRequest.count({
      where: { shipmentId: shipment.id, status: AllowanceRequestStatus.PENDING },
    });

    if (undecided > 0) {
      throw new ConflictException(
        `Shipment ${shipment.shipmentNumber} has ${undecided} allowance request(s) still awaiting accounting. Approve or decline them before completing the trip — a completed trip can no longer release cash, so the ask could never be answered.`,
      );
    }

    // The same stranding, for a charge a dispatcher added: approving it is a
    // charge write, which a closed trip refuses. Returned lines do not block —
    // accounting has already said they do not count.
    const waiting = {
      shipmentId: shipment.id,
      verificationStatus: PaymentVerificationStatus.UNVERIFIED,
    };
    const [pendingBillable, pendingAdditional] = await Promise.all([
      this.prisma.client.billableExpense.count({ where: waiting }),
      this.prisma.client.additionalCharge.count({ where: waiting }),
    ]);

    if (pendingBillable + pendingAdditional > 0) {
      throw new ConflictException(
        `Shipment ${shipment.shipmentNumber} has ${pendingBillable + pendingAdditional} charge(s) still awaiting accounting. Approve or return them before completing the trip — a completed trip's charges can no longer change, so they could never be approved.`,
      );
    }

    // EVERY ACCOUNT, not any one of them, and whether or not cash was ever
    // advanced. An account with no allowance still carries receipts — costs
    // the crew paid out of pocket — and closing over it unapproved would leave
    // those costs off the P&L for good, since nothing reopens a closed trip.
    //
    // This used to sit behind an "any advances?" early return, which was safe
    // only while reaching LIQUIDATED already required every account approved.
    // That status is gone; this check is now the whole of that guarantee.
    //
    // APPROVED is the only status that counts, and it is the last one: approval
    // is the lock, so there is nothing beyond it to also accept here.
    const outstanding = await this.prisma.client.liquidation.findMany({
      where: { shipmentId: shipment.id, status: { not: LiquidationStatus.APPROVED } },
      select: { sequence: true, custodian: { select: { firstName: true, lastName: true } } },
      orderBy: { sequence: 'asc' },
    });

    if (outstanding.length > 0) {
      // Named the way the screens name them. One person may hold several
      // accounts on a trip, so a list of names alone could read "Test Driver,
      // Test Driver" and leave the reader to work out which of the two is still
      // open.
      const who = outstanding
        .map((row) =>
          liquidationAccountLabel(
            row.custodian ? `${row.custodian.firstName} ${row.custodian.lastName}` : null,
            row.sequence,
          ),
        )
        .join(', ');

      throw new ConflictException(
        `Shipment ${shipment.shipmentNumber} has ${outstanding.length} unapproved liquidation(s) — ${who}. Every liquidation has to be approved before the trip can be completed, so the cash advanced and the costs spent are accounted for.`,
      );
    }
  }

  /**
   * Role eligibility, and — for a driver slot only — a licence that exists and
   * has not expired. The licence columns are nullable precisely because they
   * are required at this moment and not before: a helper never needs one.
   */
  private async assertEligible(staffId: string, role: CrewRole): Promise<void> {
    const crew = await this.prisma.client.staff.findFirst({
      where: { id: staffId },
      select: {
        firstName: true,
        lastName: true,
        isActive: true,
        eligibleRoles: true,
        licenseNumber: true,
        licenseExpiry: true,
      },
    });

    const field = role === CrewRole.DRIVER ? 'driverId' : 'helperId';

    if (!crew) {
      throw badRequest(field, `No crew member with id ${staffId}`);
    }

    const name = `${crew.firstName} ${crew.lastName}`;

    if (!crew.isActive) {
      throw badRequest(field, `${name} is deactivated and cannot be assigned to new work.`);
    }

    if (!crew.eligibleRoles.includes(role)) {
      throw badRequest(
        field,
        `${name} is not eligible to work as a ${role === CrewRole.DRIVER ? 'driver' : 'helper'}.`,
      );
    }

    if (role !== CrewRole.DRIVER) {
      return;
    }

    if (!crew.licenseNumber) {
      throw badRequest(field, `${name} has no licence number recorded and cannot drive.`);
    }

    if (!crew.licenseExpiry) {
      throw badRequest(field, `${name} has no licence expiry recorded and cannot drive.`);
    }

    if (crew.licenseExpiry.getTime() <= Date.now()) {
      throw badRequest(
        field,
        `${name}'s licence expired on ${crew.licenseExpiry.toISOString().slice(0, 10)} and cannot drive.`,
      );
    }
  }

  /**
   * The truck exists, and is not one that has been retired from service.
   *
   * `isActive` is checked only when the truck is CHANGING. A shipment already
   * carrying a truck that was sold last month must stay saveable — the same
   * separation of `isActive` from `deletedAt` the schema insists on everywhere
   * else: not offered for new work, still valid on history.
   */
  private async assertTruckAssignable(
    truckId: string,
    currentTruckId: string | null,
  ): Promise<void> {
    const truck = await this.prisma.client.truck.findFirst({
      where: { id: truckId },
      select: { plateNumber: true, isActive: true },
    });

    if (!truck) {
      throw badRequest('truckId', `No truck with id ${truckId}`);
    }

    if (!truck.isActive && truckId !== currentTruckId) {
      throw badRequest(
        'truckId',
        `${truck.plateNumber} is deactivated and cannot be assigned to new work.`,
      );
    }
  }

  /**
   * A broker cut larger than the freight would make the net rate negative, and
   * every figure downstream — the commission base, the crew's pay — would
   * inherit the sign. Better to refuse the input than to compute on it.
   */
  private assertNetRateIsSane(netRate: string, grossRate: string): void {
    if (netRate.startsWith('-')) {
      throw badRequest(
        'tpcAmount',
        `The third-party commission is larger than the gross rate of ${grossRate}, which would make the net rate negative.`,
      );
    }
  }

  private async assertReferencesExist(
    input: Partial<Pick<CreateShipmentInput, 'clientId' | 'thirdPartyId' | 'routeId' | 'truckId'>>,
  ): Promise<void> {
    const checks: Array<[string, string | null | undefined, () => Promise<unknown>]> = [
      [
        'clientId',
        input.clientId,
        () => this.prisma.client.client.findFirst({ where: { id: input.clientId ?? '' } }),
      ],
      [
        'thirdPartyId',
        input.thirdPartyId,
        () => this.prisma.client.thirdParty.findFirst({ where: { id: input.thirdPartyId ?? '' } }),
      ],
      [
        'routeId',
        input.routeId,
        () => this.prisma.client.route.findFirst({ where: { id: input.routeId ?? '' } }),
      ],
      [
        'truckId',
        input.truckId,
        () => this.prisma.client.truck.findFirst({ where: { id: input.truckId ?? '' } }),
      ],
    ];

    for (const [field, value, lookup] of checks) {
      if (!value) continue;

      if (!(await lookup())) {
        throw badRequest(field, `No record with id ${value}`);
      }
    }
  }
}

function badRequest(path: string, message: string): BadRequestException {
  return new BadRequestException({ message: 'Validation failed', errors: [{ path, message }] });
}

function mayVerifyCutPayment(role: UserRole): boolean {
  return (CAN_VERIFY_THIRD_PARTY_PAYMENT as readonly UserRole[]).includes(role);
}

/**
 * The verification columns a write to the cut payment should leave behind —
 * all four, always, because the CHECK enforces them together.
 */
function cutVerificationOnWriteBy(user: RequestUser) {
  return mayVerifyCutPayment(user.role)
    ? {
        tpcVerificationStatus: PaymentVerificationStatus.VERIFIED,
        tpcVerifiedBy: user.id,
        tpcVerifiedAt: new Date(),
        tpcVerificationNote: null,
      }
    : {
        tpcVerificationStatus: PaymentVerificationStatus.UNVERIFIED,
        tpcVerifiedBy: null,
        tpcVerifiedAt: null,
        tpcVerificationNote: null,
      };
}

function tpcVerificationStatusOf(row: ShipmentRow) {
  if (row.tpcVerificationStatus === null) return null;

  if (!isPaymentVerificationStatus(row.tpcVerificationStatus)) {
    throw new Error(`Shipment ${row.id} has an unrecognised third-party payment status`);
  }

  return row.tpcVerificationStatus;
}

function tpcPaymentMethodOf(row: ShipmentRow) {
  if (row.tpcPaymentMethod === null) return null;

  // The column carries a CHECK, so this needs raw SQL to reach.
  if (!isPaymentMethod(row.tpcPaymentMethod)) {
    throw new Error(`Shipment ${row.id} has an unrecognised third-party payment method`);
  }

  return row.tpcPaymentMethod;
}

function shipmentDirectionOf(row: ShipmentRow) {
  if (row.shipmentDirection === null) return null;

  // The column carries a CHECK, so this needs raw SQL to reach.
  if (!isShipmentDirection(row.shipmentDirection)) {
    throw new Error(`Shipment ${row.id} has an unrecognised shipment direction`);
  }

  return row.shipmentDirection;
}

export function toShipment(row: ShipmentRow): Shipment {
  if (!isShipmentStatus(row.status)) {
    throw new Error(`Shipment ${row.id} has an unrecognised status code ${row.status}`);
  }

  return {
    id: row.id,
    shipmentNumber: row.shipmentNumber,
    status: row.status,

    clientId: row.clientId,
    clientName: row.client?.name ?? null,
    thirdPartyId: row.thirdPartyId,
    thirdPartyName: row.thirdParty?.name ?? null,
    routeId: row.routeId,
    routeName: row.route?.name ?? null,
    truckId: row.truckId,
    truckPlateNumber: row.truck?.plateNumber ?? null,

    shipmentDate: row.shipmentDate.toISOString(),

    origin: row.origin,
    destination: row.destination,
    cargoDescription: row.cargoDescription,
    containerNumber: row.containerNumber,
    shipmentDirection: shipmentDirectionOf(row),

    driverId: row.driverId,
    driverName: row.driver ? `${row.driver.firstName} ${row.driver.lastName}` : null,
    helperId: row.helperId,
    helperName: row.helper ? `${row.helper.firstName} ${row.helper.lastName}` : null,

    dispatchedAt: dateToIso(row.dispatchedAt),
    deliveredAt: dateToIso(row.deliveredAt),
    closedAt: dateToIso(row.closedAt),
    cancelledAt: dateToIso(row.cancelledAt),

    emptyHoldingYardId: row.emptyHoldingYardId,
    emptyHoldingYardName: row.emptyHoldingYard?.name ?? null,
    emptyAtHoldingYardAt: dateToIso(row.emptyAtHoldingYardAt),
    emptyReturnYardId: row.emptyReturnYardId,
    emptyReturnYardName: row.emptyReturnYard?.name ?? null,
    emptyReturnedAt: dateToIso(row.emptyReturnedAt),
    eirReceiptId: row.eirReceiptId,
    eirFileName: row.eirReceipt?.fileName ?? null,

    grossRate: row.grossRate.toString(),
    tpcAmount: row.tpcAmount.toString(),
    netRate: row.netRate.toString(),
    appliedTpcRate: decimalToString(row.appliedTpcRate),
    tpcPaidAt: dateToIso(row.tpcPaidAt),
    tpcPaymentMethod: tpcPaymentMethodOf(row),
    tpcReferenceNumber: row.tpcReferenceNumber,
    tpcPaymentRemarks: row.tpcPaymentRemarks,
    tpcVerificationStatus: tpcVerificationStatusOf(row),
    tpcVerifiedByName: row.tpcVerifiedByUser?.name ?? null,
    tpcVerifiedAt: dateToIso(row.tpcVerifiedAt),
    tpcVerificationNote: row.tpcVerificationNote,

    gasRateOverride: decimalToString(row.gasRateOverride),
    gasRateOverrideReason: row.gasRateOverrideReason,
    appliedGasDeductionRate: decimalToString(row.appliedGasDeductionRate),
    commissionableCharges: decimalToString(row.commissionableCharges),
    grossForCommission: decimalToString(row.grossForCommission),
    gasDeductionAmount: decimalToString(row.gasDeductionAmount),
    commissionableBase: decimalToString(row.commissionableBase),
    commissionsComputedAt: dateToIso(row.commissionsComputedAt),
    // Costs two extra queries to answer, so the list leaves it false and the
    // detail endpoint overrides it. False here means "not checked", which is
    // the safe way round: it never claims freshness the server has verified.
    commissionsStale: false,
    // Likewise: one query per shipment, so the list leaves it at zero and the
    // detail endpoint answers it properly.
    totalAdvanced: '0.00',
    // The other way round from those two: the LIST answers these, over its
    // whole page at once, and the detail leaves them null because the payments
    // card asks the same question with every receipt beside it.
    amountDue: null,
    balance: null,
    // List only, for the same reason; see `liquidationsFor`.
    liquidationStatus: null,
    liquidationAccounts: 0,
    liquidationsApproved: 0,

    ...auditFields(row),
  };
}

/**
 * The staleness RULE, separated from the two queries that answer it.
 *
 * `isComputationStale` asks the database one shipment at a time, which is right
 * for a trip screen and wrong for a period: `ProfitAndLossService` reads a
 * month of shipments and already holds every billable expense and additional
 * charge in memory, so it can answer `chargesChangedSince` without a query per
 * trip. What neither of them may do is decide independently what "stale" MEANS
 * — a report calling a trip final while its own screen calls it provisional is
 * a disagreement nobody would think to look for.
 *
 * Hence a boolean rather than the rows: the caller owns how it establishes that
 * a charge moved, and this owns what follows from it.
 */
export function computationIsStale(input: {
  commissionsComputedAt: Date | null;
  rateChainUpdatedAt: Date | null;
  /** A billable expense or additional charge changed after the computation. */
  chargesChangedSince: boolean;
}): boolean {
  // Never computed, so nothing to fall behind. Not the same as "up to date",
  // and `commissionsComputed` is the flag that says which.
  if (input.commissionsComputedAt === null) {
    return false;
  }

  // A corrected gross rate, client or route moves the base for every crew
  // member on the trip, which is precisely what this flag announces.
  if (input.rateChainUpdatedAt !== null && input.rateChainUpdatedAt > input.commissionsComputedAt) {
    return true;
  }

  return input.chargesChangedSince;
}
