export interface TicketUnitPrice {
  id: string;
  unitPrice: number;
}

export interface RefundShareAllocation {
  ticketId: string;
  amount: number;
}

/**
 * Deterministic, batch-independent proportional allocation of a payment's net amount.
 *
 * 1. Every ticket of the order (sorted by id ascending) gets a fixed discounted share:
 *      share_i = floor(cum_i+1 * netBase / subtotal) - floor(cum_i * netBase / subtotal)
 *    where cum_i is the cumulative unitPrice BEFORE ticket i across ALL order tickets.
 *    Because cum_i only depends on the full ordered ticket list (never on the requested batch),
 *    refunding [t1], then [t2] yields the exact same amounts as refunding [t1, t2], and the sum
 *    over all tickets equals netBase = subtotalAmount - discountAmount to the exact XOF.
 * 2. The batch sum is capped at `budgetRemaining` (= payment.amount - sum(non-failed Refund.amount)).
 * 3. If capped, `budgetRemaining` is redistributed over the selected tickets proportional to their
 *    fixed shares via the same cumulative-floor method -> sum equals target exactly and each part <= share_i.
 */
export function allocateRefundShares(params: {
  allOrderTickets: ReadonlyArray<TicketUnitPrice>;
  subtotalAmount: number;
  discountAmount: number;
  selectedTicketIds: ReadonlyArray<string>;
  budgetRemaining: number;
}): RefundShareAllocation[] {
  const {
    allOrderTickets,
    subtotalAmount,
    discountAmount,
    selectedTicketIds,
    budgetRemaining,
  } = params;

  if (budgetRemaining <= 0 || allOrderTickets.length === 0) return [];

  const selectedSet = new Set(selectedTicketIds);
  const sortedAll = [...allOrderTickets].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );

  const sumUnitPrices = sortedAll.reduce((acc, t) => acc + t.unitPrice, 0);
  const denominator = subtotalAmount > 0 ? subtotalAmount : sumUnitPrices;
  const netBase = Math.max(0, subtotalAmount - discountAmount);
  if (denominator <= 0 || netBase <= 0) return [];

  const selectedShares: Array<{ ticketId: string; share: number }> = [];
  let cumulativeBefore = 0;

  for (const ticket of sortedAll) {
    const share =
      Math.floor(((cumulativeBefore + ticket.unitPrice) * netBase) / denominator) -
      Math.floor((cumulativeBefore * netBase) / denominator);
    cumulativeBefore += ticket.unitPrice;

    if (selectedSet.has(ticket.id)) {
      selectedShares.push({ ticketId: ticket.id, share: Math.max(0, share) });
    }
  }

  selectedShares.sort((a, b) =>
    a.ticketId < b.ticketId ? -1 : a.ticketId > b.ticketId ? 1 : 0,
  );

  const rawBatchSum = selectedShares.reduce((acc, s) => acc + s.share, 0);
  const target = Math.min(
    rawBatchSum,
    Math.max(0, Math.trunc(budgetRemaining)),
  );
  if (target <= 0) return [];

  if (target === rawBatchSum) {
    return selectedShares.map((s) => ({
      ticketId: s.ticketId,
      amount: s.share,
    }));
  }

  const result: RefundShareAllocation[] = [];
  let cumulativeShare = 0;
  let previousFloor = 0;
  for (const item of selectedShares) {
    cumulativeShare += item.share;
    const nextFloor =
      rawBatchSum > 0
        ? Math.floor((cumulativeShare * target) / rawBatchSum)
        : 0;
    result.push({
      ticketId: item.ticketId,
      amount: Math.max(0, nextFloor - previousFloor),
    });
    previousFloor = nextFloor;
  }

  return result;
}
