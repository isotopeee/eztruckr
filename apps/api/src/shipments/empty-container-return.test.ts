import { ConflictException } from '@nestjs/common';
import {
  createPrismaClient,
  testUuid,
  withActor,
  withTriggersSuspended,
  type ExtendedPrismaClient,
} from '@eztruckr/db';
import { ShipmentStatus, YardType, transitionShipmentSchema } from '@eztruckr/types';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ReceiptsService } from '../liquidation/receipts.service';
import { YardsService } from '../master-data/yards.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { StorageService } from '../storage/storage.service';
import { ShipmentsService } from './shipments.service';

/**
 * After delivery the empty container goes back, and the trip records where.
 *
 * What is worth pinning is the shape of the path — the holding yard optional,
 * the return not, and no way round it to COMPLETED — and what the return has
 * to carry: a live return yard and an EIR that is this trip's own.
 */

let prisma: ExtendedPrismaClient;
let available = false;
let shipments: ShipmentsService;
let yards: YardsService;
let receipts: ReceiptsService;

let adminId: string;
let clientId: string;
let holdingYardId: string;
let returnYardId: string;

const PREFIX = '00000010-';
const id = (name: string) => testUuid('00000010', name);

async function cleanup(): Promise<void> {
  await withTriggersSuspended(prisma, async (tx) => {
    for (const table of ['shipment', 'receipt', 'yard', 'client']) {
      await tx.$executeRawUnsafe(`DELETE FROM "${table}" WHERE id::text LIKE '${PREFIX}%'`);
    }
    // Yards created through the service get ids it mints, so they are matched
    // by the prefix every name in this suite carries.
    await tx.$executeRawUnsafe(`DELETE FROM "yard" WHERE name LIKE '%${PREFIX}%'`);
  });
}

const act = <T>(fn: () => Promise<T>): Promise<T> => withActor({ userId: adminId }, fn);

beforeAll(async () => {
  prisma = createPrismaClient();

  try {
    await prisma.$queryRaw`SELECT 1`;
    available = true;
  } catch {
    console.warn('[empty-container-return] database unreachable — skipping integration tests');
    return;
  }

  const admin = await prisma.user.findFirst({ where: { email: 'admin@eztruckr.ph' } });
  if (!admin) throw new Error('Seed the database first: pnpm db:seed');
  adminId = admin.id;

  const service = { client: prisma } as unknown as PrismaService;
  shipments = new ShipmentsService(service);
  yards = new YardsService(service);
  receipts = new ReceiptsService(service, {
    remove: async () => undefined,
  } as unknown as StorageService);
});

afterAll(async () => {
  if (available) await cleanup();
  await prisma.$disconnect();
});

beforeEach(async () => {
  if (!available) return;
  await cleanup();

  await act(async () => {
    clientId = (
      await prisma.client.create({ data: { id: id('client'), name: `Client ${PREFIX}` } })
    ).id;
    holdingYardId = (
      await prisma.yard.create({
        data: { id: id('holding'), yardType: YardType.EMPTY_HOLDING, name: `Holding ${PREFIX}` },
      })
    ).id;
    returnYardId = (
      await prisma.yard.create({
        data: { id: id('return'), yardType: YardType.EMPTY_RETURN, name: `Return ${PREFIX}` },
      })
    ).id;
  });
});

async function deliveredTrip(key: string): Promise<string> {
  return act(async () => {
    const row = await prisma.shipment.create({
      data: {
        id: id(`shipment-${key}`),
        shipmentNumber: id(`SHP-${key}`).toUpperCase(),
        status: ShipmentStatus.DELIVERED,
        clientId,
        origin: 'Manila',
        destination: 'Batangas',
        grossRate: '20000.0000',
        netRate: '20000.0000',
      },
    });
    return row.id;
  });
}

async function eir(key: string): Promise<string> {
  return act(async () => {
    const row = await prisma.receipt.create({
      data: {
        id: id(`eir-${key}`),
        fileName: 'eir.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 1024,
        storageKey: `${PREFIX}${key}.pdf`,
      },
    });
    return row.id;
  });
}

describe('the transition payload', () => {
  it('requires a yard for both empty steps and an EIR for the return', () => {
    const holding = transitionShipmentSchema.safeParse({
      to: ShipmentStatus.EMPTY_AT_HOLDING_YARD,
    });
    const returned = transitionShipmentSchema.safeParse({ to: ShipmentStatus.EMPTY_RETURNED });

    expect(holding.success).toBe(false);
    expect(returned.success).toBe(false);
    expect(returned.error?.issues.map((issue) => issue.path[0]).sort()).toEqual([
      'eirReceiptId',
      'yardId',
    ]);
  });

  it('refuses a yard or an EIR on a step that takes neither', () => {
    const yard = '00000010-0000-7000-8000-000000000001';

    expect(
      transitionShipmentSchema.safeParse({ to: ShipmentStatus.DISPATCHED, yardId: yard }).success,
    ).toBe(false);
    expect(
      transitionShipmentSchema.safeParse({
        to: ShipmentStatus.EMPTY_AT_HOLDING_YARD,
        yardId: yard,
        eirReceiptId: yard,
      }).success,
    ).toBe(false);
  });
});

describe('returning the empty', () => {
  it('no longer lets a delivered trip complete without it', async () => {
    if (!available) return;

    const shipmentId = await deliveredTrip('skip');

    await expect(
      act(() =>
        shipments.transition(shipmentId, { to: ShipmentStatus.COMPLETED, occurredAt: null }),
      ),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('goes through the holding yard and records both yards', async () => {
    if (!available) return;

    const shipmentId = await deliveredTrip('via-holding');

    const held = await act(() =>
      shipments.transition(shipmentId, {
        to: ShipmentStatus.EMPTY_AT_HOLDING_YARD,
        occurredAt: null,
        yardId: holdingYardId,
      }),
    );

    expect(held.status).toBe(ShipmentStatus.EMPTY_AT_HOLDING_YARD);
    expect(held.emptyHoldingYardName).toBe(`Holding ${PREFIX}`);
    expect(held.emptyAtHoldingYardAt).not.toBeNull();

    const returned = await act(async () =>
      shipments.transition(shipmentId, {
        to: ShipmentStatus.EMPTY_RETURNED,
        occurredAt: null,
        yardId: returnYardId,
        eirReceiptId: await eir('via-holding'),
      }),
    );

    expect(returned.status).toBe(ShipmentStatus.EMPTY_RETURNED);
    expect(returned.emptyHoldingYardId).toBe(holdingYardId);
    expect(returned.emptyReturnYardName).toBe(`Return ${PREFIX}`);
    expect(returned.eirFileName).toBe('eir.pdf');
  });

  it('may skip the holding yard', async () => {
    if (!available) return;

    const shipmentId = await deliveredTrip('direct');

    const returned = await act(async () =>
      shipments.transition(shipmentId, {
        to: ShipmentStatus.EMPTY_RETURNED,
        occurredAt: null,
        yardId: returnYardId,
        eirReceiptId: await eir('direct'),
      }),
    );

    expect(returned.status).toBe(ShipmentStatus.EMPTY_RETURNED);
    expect(returned.emptyHoldingYardId).toBeNull();
  });

  it('refuses a holding yard where a return yard is asked for', async () => {
    if (!available) return;

    const shipmentId = await deliveredTrip('wrong-kind');

    await expect(
      act(async () =>
        shipments.transition(shipmentId, {
          to: ShipmentStatus.EMPTY_RETURNED,
          occurredAt: null,
          yardId: holdingYardId,
          eirReceiptId: await eir('wrong-kind'),
        }),
      ),
    ).rejects.toMatchObject({
      response: { errors: [{ message: expect.stringMatching(/is not an empty return yard/) }] },
    });
  });

  it('refuses a deactivated yard', async () => {
    if (!available) return;

    const shipmentId = await deliveredTrip('inactive');
    await act(() => yards.update(returnYardId, { isActive: false }));

    await expect(
      act(async () =>
        shipments.transition(shipmentId, {
          to: ShipmentStatus.EMPTY_RETURNED,
          occurredAt: null,
          yardId: returnYardId,
          eirReceiptId: await eir('inactive'),
        }),
      ),
    ).rejects.toMatchObject({
      response: {
        errors: [{ message: expect.stringMatching(/no longer an active empty return yard/) }],
      },
    });
  });

  it("refuses another trip's EIR", async () => {
    if (!available) return;

    const first = await deliveredTrip('eir-first');
    const second = await deliveredTrip('eir-second');
    const receiptId = await eir('shared');

    await act(() =>
      shipments.transition(first, {
        to: ShipmentStatus.EMPTY_RETURNED,
        occurredAt: null,
        yardId: returnYardId,
        eirReceiptId: receiptId,
      }),
    );

    await expect(
      act(() =>
        shipments.transition(second, {
          to: ShipmentStatus.EMPTY_RETURNED,
          occurredAt: null,
          yardId: returnYardId,
          eirReceiptId: receiptId,
        }),
      ),
    ).rejects.toMatchObject({
      response: {
        errors: [{ message: expect.stringMatching(/already the EIR of another shipment/) }],
      },
    });
  });

  it('keeps the EIR out of the orphan sweep', async () => {
    if (!available) return;

    const shipmentId = await deliveredTrip('sweep');
    const receiptId = await eir('sweep');

    await act(() =>
      shipments.transition(shipmentId, {
        to: ShipmentStatus.EMPTY_RETURNED,
        occurredAt: null,
        yardId: returnYardId,
        eirReceiptId: receiptId,
      }),
    );
    await prisma.$executeRawUnsafe(
      `UPDATE receipt SET "uploadedAt" = now() - interval '2 days' WHERE id = '${receiptId}'::uuid`,
    );

    await act(() => receipts.sweepOrphans(1));

    expect(await prisma.receipt.count({ where: { id: receiptId } })).toBe(1);
  });

  it('is enforced by the database, not only the service', async () => {
    if (!available) return;

    const shipmentId = await deliveredTrip('raw');

    await expect(
      prisma.$executeRawUnsafe(
        `UPDATE shipment SET status = ${ShipmentStatus.EMPTY_RETURNED} WHERE id = '${shipmentId}'::uuid`,
      ),
    ).rejects.toThrow(/shipment_empty_return_matches_status/);
  });
});

describe('the yard directory', () => {
  it('deactivate a yard a trip names rather than deleting it', async () => {
    if (!available) return;

    const shipmentId = await deliveredTrip('removal');

    await act(() =>
      shipments.transition(shipmentId, {
        to: ShipmentStatus.EMPTY_AT_HOLDING_YARD,
        occurredAt: null,
        yardId: holdingYardId,
      }),
    );

    const outcome = await act(() => yards.remove(holdingYardId));

    expect(outcome.outcome).toBe('DEACTIVATED');
    expect((await yards.get(holdingYardId)).isActive).toBe(false);
  });

  it('soft-delete one nothing names', async () => {
    if (!available) return;

    const outcome = await act(() => yards.remove(returnYardId));

    expect(outcome.outcome).toBe('SOFT_DELETED');
  });

  it('filters by type for the pickers', async () => {
    if (!available) return;

    const page = await yards.list({
      page: 1,
      pageSize: 200,
      includeInactive: false,
      search: PREFIX,
      yardType: YardType.EMPTY_RETURN,
    });

    expect(page.items.map((yard) => yard.id)).toEqual([returnYardId]);
  });

  it('allows the same name once per type', async () => {
    if (!available) return;

    const twin = await act(() =>
      yards.create({
        yardType: YardType.EMPTY_HOLDING,
        name: `Return ${PREFIX}`,
        address: null,
        remarks: null,
        isActive: true,
      }),
    );

    expect(twin.yardType).toBe(YardType.EMPTY_HOLDING);
  });

  it('refuses to re-type a yard a trip names, and allows it otherwise', async () => {
    if (!available) return;

    const shipmentId = await deliveredTrip('retype');

    await act(() =>
      shipments.transition(shipmentId, {
        to: ShipmentStatus.EMPTY_AT_HOLDING_YARD,
        occurredAt: null,
        yardId: holdingYardId,
      }),
    );

    await expect(
      act(() => yards.update(holdingYardId, { yardType: YardType.EMPTY_RETURN })),
    ).rejects.toBeInstanceOf(ConflictException);

    const retyped = await act(() =>
      yards.update(returnYardId, { yardType: YardType.EMPTY_HOLDING }),
    );

    expect(retyped.yardType).toBe(YardType.EMPTY_HOLDING);
  });
});
