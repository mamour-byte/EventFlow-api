-- M1 Phase 0: commission snapshot on Order + per-ticket refund allocation (RefundTicket).

-- AlterTable
ALTER TABLE "Order" ADD COLUMN "commissionAmount" INTEGER NOT NULL DEFAULT 0;

-- AddForeignKey & indexes for RefundTicket
CREATE TABLE "RefundTicket" (
    "id" UUID NOT NULL,
    "refundId" UUID NOT NULL,
    "ticketId" UUID NOT NULL,
    "amount" INTEGER NOT NULL,
    "releasedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RefundTicket_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "RefundTicket_refundId_ticketId_key" ON "RefundTicket"("refundId", "ticketId");
CREATE INDEX "RefundTicket_ticketId_idx" ON "RefundTicket"("ticketId");

-- At most one active (non-released) refund link per ticket:
-- concurrent refund requests and double-spend attempts are rejected by PostgreSQL.
CREATE UNIQUE INDEX "RefundTicket_active_ticket_key"
  ON "RefundTicket"("ticketId")
  WHERE "releasedAt" IS NULL;

ALTER TABLE "RefundTicket"
  ADD CONSTRAINT "RefundTicket_refundId_fkey" FOREIGN KEY ("refundId") REFERENCES "Refund"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "RefundTicket_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "Ticket"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "RefundTicket"
  ADD CONSTRAINT "chk_refund_ticket_amount" CHECK ("amount" >= 0);

ALTER TABLE "Order"
  ADD CONSTRAINT "chk_order_commission_amount" CHECK (
    "commissionAmount" >= 0 AND "commissionAmount" <= ("subtotalAmount" - "discountAmount")
  );
