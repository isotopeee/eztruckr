-- A shipment can be cancelled: a booking the client called off, kept on the
-- record rather than removed.
--
-- CANCELLED is code 8. 5 and 6 stay retired and are never reused (see
-- 20261106120000_retire_liquidation_shipment_statuses), so the set is append-only.
--
-- `cancelledAt` is stamped by the transition, like `closedAt`, and the CHECK
-- keeps the pair honest: a cancelled trip says when, and no other trip does.

ALTER TABLE shipment ADD COLUMN "cancelledAt" TIMESTAMPTZ(6);

ALTER TABLE shipment DROP CONSTRAINT shipment_status_code_valid;
ALTER TABLE shipment ADD CONSTRAINT shipment_status_code_valid CHECK ((status = ANY (ARRAY[1, 2, 3, 4, 7, 8])));

ALTER TABLE shipment ADD CONSTRAINT shipment_cancelled_at_matches_status
  CHECK (((status = 8) = ("cancelledAt" IS NOT NULL)));
