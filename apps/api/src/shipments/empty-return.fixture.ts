import type { ExtendedPrismaClient } from '@eztruckr/db';
import { ShipmentStatus, YardType } from '@eztruckr/types';

/**
 * TEST SUPPORT: what a trip at EMPTY_RETURNED carries.
 *
 * Completion is reached only through the empty return now, and the database
 * refuses that status without a return yard, a time and an EIR — so a test
 * about closing a trip, which writes the status straight to the row to skip
 * the steps it is not about, needs those three as well. One place to make
 * them, so the shape is not re-guessed in every suite.
 *
 * Call inside `withActor`: both rows need a `createdBy`. The ids come from the
 * suite's own prefix, so its cleanup must delete `yard` and
 * `receipt` rows under that prefix.
 */
export async function emptyReturnedFields(
  prisma: ExtendedPrismaClient,
  id: (name: string) => string,
  key: string,
): Promise<{
  status: typeof ShipmentStatus.EMPTY_RETURNED;
  emptyReturnYardId: string;
  emptyReturnedAt: Date;
  eirReceiptId: string;
}> {
  const yard = await prisma.yard.create({
    data: {
      id: id(`return-yard-${key}`),
      yardType: YardType.EMPTY_RETURN,
      name: `Return yard ${id(key)}`,
    },
  });

  const eir = await prisma.receipt.create({
    data: {
      id: id(`eir-${key}`),
      fileName: 'eir.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 1024,
      storageKey: `test/${id(`eir-${key}`)}.pdf`,
    },
  });

  return {
    status: ShipmentStatus.EMPTY_RETURNED,
    emptyReturnYardId: yard.id,
    emptyReturnedAt: new Date(),
    eirReceiptId: eir.id,
  };
}
