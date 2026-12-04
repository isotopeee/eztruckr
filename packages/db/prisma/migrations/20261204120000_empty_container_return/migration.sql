-- After delivery the empty container goes back to the shipping line, and the
-- trip now records it: two statuses between DELIVERED and COMPLETED, the yard
-- directory they name, and the Equipment Interchange Receipt (EIR).
--
--   DELIVERED -> EMPTY_AT_HOLDING_YARD (9) -> EMPTY_RETURNED (10) -> COMPLETED
--   DELIVERED ------------------------------> EMPTY_RETURNED (10)
--
-- The holding yard is optional; the return is not.
--
-- APPENDED, NOT RENUMBERED: 9 and 10 belong before COMPLETED (7) in the
-- workflow, which is exactly why order comes from SHIPMENT_STATUS_SEQUENCE and
-- never from the code. 5 and 6 stay retired.
--
-- Existing COMPLETED trips predate the step and carry no yard or EIR, so the
-- CHECKs below require the return's facts AT EMPTY_RETURNED, and only permit
-- them (never require them) once COMPLETED.

-- ---------------------------------------------------------------------------
-- The yard directory: ONE table with a type, so a new kind of yard is a code
-- appended to YardType and this CHECK widened, not a new table.
--
-- ONE TYPE PER ROW. A depot that both holds and takes back empties is two
-- rows — hence the name is unique per type, not across the table.
-- ---------------------------------------------------------------------------

CREATE TABLE "yard" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "yardType" SMALLINT NOT NULL,
    "name" TEXT NOT NULL,
    "address" TEXT,
    "remarks" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,
    "createdBy" UUID,
    "updatedBy" UUID,
    "deletedAt" TIMESTAMPTZ(6),
    "deletedBy" UUID,

    CONSTRAINT "yard_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "yard_yardType_idx" ON "yard"("yardType");
CREATE INDEX "yard_isActive_idx" ON "yard"("isActive");
CREATE INDEX "yard_deletedAt_idx" ON "yard"("deletedAt");

CREATE UNIQUE INDEX yard_type_name_live_key
  ON yard USING btree ("yardType", name) WHERE ("deletedAt" IS NULL);

ALTER TABLE "yard" ADD CONSTRAINT "yard_createdBy_fkey"
  FOREIGN KEY ("createdBy") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "yard" ADD CONSTRAINT "yard_updatedBy_fkey"
  FOREIGN KEY ("updatedBy") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "yard" ADD CONSTRAINT "yard_deletedBy_fkey"
  FOREIGN KEY ("deletedBy") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE yard ADD CONSTRAINT yard_created_by_required
  CHECK (("createdBy" IS NOT NULL));
ALTER TABLE yard ADD CONSTRAINT yard_soft_delete_consistent
  CHECK (((("deletedAt" IS NULL) AND ("deletedBy" IS NULL)) OR ("deletedAt" IS NOT NULL)));

-- Code set: YardType (1 EMPTY_HOLDING, 2 EMPTY_RETURN). `code-constraints.test.ts`
-- reads this back and compares it with the TypeScript declaration.
ALTER TABLE yard ADD CONSTRAINT yard_type_code_valid
  CHECK (("yardType" = ANY (ARRAY[1, 2])));

COMMENT ON COLUMN yard."yardType" IS 'Code set: YardType (@eztruckr/types): 1 EMPTY_HOLDING, 2 EMPTY_RETURN. Decides which shipment step may name the yard; checked by the service, since a foreign key cannot see it.';

-- ---------------------------------------------------------------------------
-- The shipment's side.
-- ---------------------------------------------------------------------------

ALTER TABLE "shipment"
  ADD COLUMN "emptyHoldingYardId" UUID,
  ADD COLUMN "emptyAtHoldingYardAt" TIMESTAMPTZ(6),
  ADD COLUMN "emptyReturnYardId" UUID,
  ADD COLUMN "emptyReturnedAt" TIMESTAMPTZ(6),
  ADD COLUMN "eirReceiptId" UUID;

CREATE INDEX "shipment_emptyHoldingYardId_idx" ON "shipment"("emptyHoldingYardId");
CREATE INDEX "shipment_emptyReturnYardId_idx" ON "shipment"("emptyReturnYardId");

-- Both point at the one directory. That the holding column names an
-- EMPTY_HOLDING yard and the return column an EMPTY_RETURN one is the
-- service's check: a plain foreign key cannot see the type.
ALTER TABLE "shipment" ADD CONSTRAINT "shipment_emptyHoldingYardId_fkey"
  FOREIGN KEY ("emptyHoldingYardId") REFERENCES "yard"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "shipment" ADD CONSTRAINT "shipment_emptyReturnYardId_fkey"
  FOREIGN KEY ("emptyReturnYardId") REFERENCES "yard"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- RESTRICT, not the SET NULL every other receipt link uses: the EIR is
-- required, so losing it would violate the CHECK below rather than leave a
-- row quietly missing its proof. `ReceiptsService.referenceCount` counts this
-- column too, so the orphan sweep never gets as far as trying.
ALTER TABLE "shipment" ADD CONSTRAINT "shipment_eirReceiptId_fkey"
  FOREIGN KEY ("eirReceiptId") REFERENCES "receipt"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE shipment DROP CONSTRAINT shipment_status_code_valid;
ALTER TABLE shipment ADD CONSTRAINT shipment_status_code_valid
  CHECK ((status = ANY (ARRAY[1, 2, 3, 4, 7, 8, 9, 10])));

-- The holding yard and its time travel together, appear only from
-- EMPTY_AT_HOLDING_YARD on, and are always present AT it.
ALTER TABLE shipment ADD CONSTRAINT shipment_empty_holding_yard_complete
  CHECK ((("emptyHoldingYardId" IS NULL) = ("emptyAtHoldingYardAt" IS NULL)));
ALTER TABLE shipment ADD CONSTRAINT shipment_empty_holding_yard_matches_status
  CHECK (((status <> 9) OR ("emptyAtHoldingYardAt" IS NOT NULL))
     AND (("emptyAtHoldingYardAt" IS NULL) OR (status = ANY (ARRAY[9, 10, 7]))));

-- The return yard, its time and the EIR: all three or none, present AT
-- EMPTY_RETURNED, and permitted only from it on.
ALTER TABLE shipment ADD CONSTRAINT shipment_empty_return_complete
  CHECK (((("emptyReturnYardId" IS NULL) = ("emptyReturnedAt" IS NULL))
      AND (("emptyReturnedAt" IS NULL) = ("eirReceiptId" IS NULL))));
ALTER TABLE shipment ADD CONSTRAINT shipment_empty_return_matches_status
  CHECK (((status <> 10) OR ("emptyReturnedAt" IS NOT NULL))
     AND (("emptyReturnedAt" IS NULL) OR (status = ANY (ARRAY[10, 7]))));

-- Workflow position, for the list's Status sort. Must match
-- SHIPMENT_STATUS_SEQUENCE; `code-constraints.test.ts` checks it does.
-- CANCELLED is outside the workflow and sorts after it.
ALTER TABLE shipment ADD COLUMN "statusRank" SMALLINT GENERATED ALWAYS AS (
  CASE status
    WHEN 1 THEN 0
    WHEN 2 THEN 1
    WHEN 3 THEN 2
    WHEN 4 THEN 3
    WHEN 9 THEN 4
    WHEN 10 THEN 5
    WHEN 7 THEN 6
    ELSE 99
  END
) STORED;

COMMENT ON COLUMN shipment.status IS 'Code set: ShipmentStatus (1 DRAFT, 2 DISPATCHED, 3 IN_TRANSIT, 4 DELIVERED, 9 EMPTY_AT_HOLDING_YARD, 10 EMPTY_RETURNED, 7 COMPLETED, 8 CANCELLED). Order from SHIPMENT_STATUS_SEQUENCE in @eztruckr/types, never from the value.';
COMMENT ON COLUMN shipment."statusRank" IS 'Generated from status: position in SHIPMENT_STATUS_SEQUENCE (99 for CANCELLED). Sort key only; never written.';
COMMENT ON COLUMN shipment."eirReceiptId" IS 'Equipment Interchange Receipt issued by the return yard. Required at EMPTY_RETURNED.';
