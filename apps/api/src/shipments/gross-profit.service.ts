import { Injectable } from '@nestjs/common';
import {
  isGrossProfitProvisional,
  LiquidationStatus,
  money,
  ShipmentStatus,
  sum,
  toDecimalString,
  type GrossProfit,
} from '@eztruckr/types';
import { PrismaService } from '../prisma/prisma.service';
import {
  billedGrossRate,
  COUNTED_CHARGE,
  revenueAsStrings,
  revenueOf,
  type AdditionalChargeRow,
  type BillableExpenseRow,
} from './shipment-revenue';
import { ShipmentsService } from './shipments.service';

/**
 * What the trip made.
 *
 * DERIVED, NEVER STORED — the same decision as `recognisedCost`,
 * `commissionsStale` and `totalAdvanced`, and for the same reason: a
 * `grossProfit` column would be a second copy of a fact that six other tables
 * already determine, and every one of them can change after it was written.
 * Recomputing costs six counts; a stale column costs a wrong number in a
 * meeting.
 *
 * WHAT IS COUNTED, and the three things that are deliberately not, are set out
 * on `grossProfitSchema`. The short version of the omissions: an allowance is
 * a receivable rather than a cost, the gas deduction moves the commission base
 * and nothing else, and a settlement is cash squaring an advance. Counting any
 * of them would book the same peso twice.
 *
 * THE LIQUIDATION COUNTS AS IT RUNS, approved or not, and that is not the P&L
 * recognition rule being broken — it is a different question. What has POSTED
 * is `Liquidation.recognisedCost`, still zero until approval and still derived
 * from the status. What the trip has SPENT is this, and a manager watching a
 * trip in transit is asking the second one: money the crew have demonstrably
 * spent does not become less spent by waiting for a signature. The response
 * carries `costsRecognised` and `isProvisional` so the two are never confused.
 */
@Injectable()
export class GrossProfitService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly shipments: ShipmentsService,
  ) {}

  async forShipment(shipmentId: string): Promise<GrossProfit> {
    const shipment = await this.shipments.load(shipmentId);

    const [billable, additional, companyPaid, commissions, liquidations, commissionsStale] =
      await Promise.all([
        // The revenue side's rows. Summed by `revenueOf`, which is also what
        // answers what the CLIENT OWES — see `shipment-revenue.ts` — so an
        // invoice and a margin cannot be built on different arithmetic. The
        // same read supplies the billable total the cost side needs, so the
        // two halves cannot disagree about which rebills exist.
        this.prisma.client.billableExpense.findMany({
          where: { shipmentId, ...COUNTED_CHARGE },
          select: { amount: true, billedAmount: true, liquidationId: true },
        }),
        this.prisma.client.additionalCharge.findMany({
          where: { shipmentId, ...COUNTED_CHARGE },
          select: { amount: true },
        }),
        this.prisma.client.companyPaidExpense.findMany({
          where: { shipmentId },
          select: { amount: true },
        }),
        this.prisma.client.commission.findMany({
          where: { shipmentId },
          select: { amount: true },
        }),
        this.prisma.client.liquidation.findMany({
          where: { shipmentId },
          select: { status: true, totalLiquidated: true },
        }),
        this.shipments.isComputationStale(shipmentId),
      ]);

    return grossProfitOf(shipmentId, {
      // A cancelled trip earned nothing, and so owes its broker nothing either.
      grossRate: billedGrossRate(shipment),
      tpcAmount: shipment.status === ShipmentStatus.CANCELLED ? '0' : shipment.tpcAmount,
      billable,
      additional,
      companyPaid,
      commissions,
      liquidations,
      commissionsComputed: shipment.commissionsComputedAt !== null,
      commissionsStale,
    });
  }
}

/**
 * The rows one trip's profit is computed from.
 *
 * Structural rather than Prisma payload types, for the reason spelled out on
 * `BillableExpenseRow`: the period report loads a month of these in batched
 * `IN` queries and groups them by shipment, and it must be able to hand them
 * over without casting.
 *
 * `commissionsComputed` and `commissionsStale` arrive as ANSWERS rather than as
 * the columns behind them. Both are derived — the first from
 * `commissionsComputedAt`, the second by `isComputationStale` comparing four
 * timestamps — and re-deriving either here would be a second copy of a rule
 * that already has one home.
 */
export interface GrossProfitRows {
  grossRate: { toString(): string };
  tpcAmount: { toString(): string };
  billable: readonly BillableExpenseRow[];
  additional: readonly AdditionalChargeRow[];
  companyPaid: readonly { amount: { toString(): string } }[];
  commissions: readonly { amount: { toString(): string } }[];
  liquidations: readonly { status: number; totalLiquidated: { toString(): string } }[];
  commissionsComputed: boolean;
  commissionsStale: boolean;
}

/**
 * What the trip made, over rows somebody else loaded.
 *
 * EXTRACTED SO A PERIOD CAN BE ADDED UP WITHOUT RE-SPELLING IT.
 * `ProfitAndLossService` needs this figure for every trip in a month, and had
 * only two ways to get it: call `forShipment` in a loop — seven queries a trip,
 * so a thousand-trip year is seven thousand round trips — or write the same
 * four-term subtraction a second time against grouped aggregates. The second is
 * the defect this codebase keeps finding: two spellings of one sum that agree
 * until somebody edits one. Splitting the query off the arithmetic refuses both.
 *
 * PURE, and every decision it encodes is documented on `grossProfitSchema`:
 * what counts as revenue, what counts as cost, why a rebill is revenue always
 * and a cost only when the office paid, and the four things — the allowance,
 * the gas deduction, the settlement variance and the client's payment — that
 * are deliberately absent.
 */
export function grossProfitOf(shipmentId: string, rows: GrossProfitRows): GrossProfit {
  const income = revenueOf(rows.grossRate, rows.billable, rows.additional);
  const revenue = income.revenue;

  // EVERY ACCOUNT, not any one of them. A trip carries one liquidation per
  // cash holder, so reading a single row counted the driver's claims and
  // dropped the helper's — a cost understated by exactly one custodian's
  // spending, on the trips most likely to have a lot of it. The same
  // correction was already made where a trip closes; this was the copy of
  // the old one-account assumption that outlived it.
  //
  // THE RUNNING TOTAL, not just the approved one. `totalLiquidated` is
  // refreshed on every line change while a liquidation is open and frozen at
  // approval, so this one column is the right read in both states — and
  // reading it rather than re-summing the lines means an approved figure is
  // the figure that was actually approved.
  const liquidatedExpenses = sum(rows.liquidations.map((row) => row.totalLiquidated));

  // APPROVED EVERYWHERE, or the cost is still moving. The driver squaring up
  // says nothing about the helper still holding change, and `every` on an
  // empty list is true — hence the guard, or a trip with no account at all
  // would report its costs as settled.
  const costsRecognised =
    rows.liquidations.length > 0 &&
    rows.liquidations.every((row) => row.status === LiquidationStatus.APPROVED);

  const companyPaidExpenses = sum(rows.companyPaid.map((row) => row.amount));
  const crewCommissions = sum(rows.commissions.map((row) => row.amount));

  // THE BROKER'S CUT IS A COST, not a discount on revenue. The client is billed
  // the gross rate and the cut is paid out of it, so netting it off revenue
  // would under-report what was invoiced; leaving it out of cost would hand
  // the broker's money to the trip as profit.
  const thirdPartyCommission = money(rows.tpcAmount);

  // A REBILL IS A COST ONLY IF THE OFFICE PAID FOR IT, which is what
  // `BillableExpense.liquidationId` records.
  //
  // With no link the row IS the disbursement — it carries the date, payee,
  // reference and receipt that `CompanyPaidExpense` and `LiquidationLine`
  // carry, refused by the same shape of payee CHECK, and nothing else in the
  // database has the permit on it. Counting it only as revenue booked the
  // recovery and dropped the spending, so every such rebill added its whole
  // amount to profit.
  //
  // With a link the crew paid for it out of cash they hold, and the cost
  // arrives as a liquidation line inside `liquidatedExpenses` above. Charging
  // it here as well would count the same permit twice, which is the mirror of
  // the first mistake and just as invisible on the screen.
  //
  // Charged at the billed amount, because one column is what the row stores —
  // a company-paid rebill nets to zero by construction rather than by two
  // separately-maintained figures happening to agree. If a rebill ever needs
  // a markup, that is a second column on the row, not a second sum here.
  const cost = liquidatedExpenses
    .add(companyPaidExpenses)
    .add(income.companyPaidBillableExpenses)
    .add(crewCommissions)
    .add(thirdPartyCommission);

  const grossProfit = revenue.subtract(cost);

  const basis = {
    costsRecognised,
    commissionsComputed: rows.commissionsComputed,
    commissionsStale: rows.commissionsStale,
  };

  return {
    shipmentId,

    // Every figure at 2dp, INCLUDING the two copied off the shipment.
    // `Decimal.toString()` drops trailing zeros, so a raw echo would put
    // "50000" beside a computed "48500.00" in one breakdown — and a column
    // of numbers that disagree about their own format is the first thing
    // that makes a reader doubt the arithmetic.
    ...revenueAsStrings(income),

    liquidatedExpenses: toDecimalString(liquidatedExpenses),
    companyPaidExpenses: toDecimalString(companyPaidExpenses),
    companyPaidBillableExpenses: toDecimalString(income.companyPaidBillableExpenses),
    crewCommissions: toDecimalString(crewCommissions),
    thirdPartyCommission: toDecimalString(thirdPartyCommission),
    cost: toDecimalString(cost),

    grossProfit: toDecimalString(grossProfit),
    margin: marginOf(grossProfit, revenue),

    ...basis,
    isProvisional: isGrossProfitProvisional(basis),
  };
}

/**
 * Gross profit over revenue, to four places.
 *
 * The ONE division in the money path, and it is presentational: nothing reads
 * this back and no stored figure derives from it. Done here rather than in the
 * browser so there is a single place where a margin is defined, and returned as
 * a string like every other number that crosses the wire.
 *
 * Null on zero revenue rather than zero. A trip that billed nothing has no
 * margin; reporting "0.0000" would read like a real one that happened to break
 * even, which is a different and much less alarming fact.
 */
function marginOf(grossProfit: ReturnType<typeof money>, revenue: ReturnType<typeof money>) {
  if (revenue.intValue === 0) return null;

  return (grossProfit.value / revenue.value).toFixed(4);
}
