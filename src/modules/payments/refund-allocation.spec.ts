import { allocateRefundShares } from './refund-allocation';

describe('allocateRefundShares', () => {
  // Prix variés non divisibles pour exercer la méthode des planchers cumulés.
  const allOrderTickets = [
    { id: 't-1', unitPrice: 10_000 },
    { id: 't-2', unitPrice: 7_000 },
    { id: 't-3', unitPrice: 13_333 },
    { id: 't-4', unitPrice: 9_999 },
    { id: 't-5', unitPrice: 9_668 },
  ];
  const subtotalAmount = 50_000;
  const discountAmount = 3_333;
  const netBase = subtotalAmount - discountAmount; // 46 667

  function toMap(list: Array<{ ticketId: string; amount: number }>) {
    return new Map(list.map((a) => [a.ticketId, a.amount]));
  }

  it('répartit exactement netBase = subtotal - discount sur l’ensemble des billets (à l’unité XOF près)', () => {
    const all = allocateRefundShares({
      allOrderTickets,
      subtotalAmount,
      discountAmount,
      selectedTicketIds: allOrderTickets.map((t) => t.id),
      budgetRemaining: netBase,
    });
    const sum = all.reduce((acc, a) => acc + a.amount, 0);
    expect(sum).toBe(netBase);
    expect(all).toHaveLength(allOrderTickets.length);
  });

  it('est indépendant du lot et de l’ordre : rembourser par sous-lots == rembourser ensemble', () => {
    const together = toMap(
      allocateRefundShares({
        allOrderTickets,
        subtotalAmount,
        discountAmount,
        selectedTicketIds: ['t-1', 't-2', 't-3', 't-4'],
        budgetRemaining: netBase,
      }),
    );

    const batches: string[][] = [
      ['t-1'],
      ['t-4', 't-2'],
      ['t-3'],
    ];
    const split = new Map<string, number>();
    for (const batch of batches) {
      const res = allocateRefundShares({
        allOrderTickets,
        subtotalAmount,
        discountAmount,
        selectedTicketIds: batch,
        budgetRemaining: netBase,
      });
      for (const r of res) {
        split.set(r.ticketId, (split.get(r.ticketId) ?? 0) + r.amount);
      }
    }

    expect(Object.fromEntries(split)).toEqual(Object.fromEntries(together));

    // L'ordre d'entrée de selectedTicketIds et de allOrderTickets ne change rien.
    const shuffled = toMap(
      allocateRefundShares({
        allOrderTickets: [...allOrderTickets].reverse(),
        subtotalAmount,
        discountAmount,
        selectedTicketIds: ['t-4', 't-1', 't-3', 't-2'],
        budgetRemaining: netBase,
      }),
    );
    expect(Object.fromEntries(shuffled)).toEqual(Object.fromEntries(together));
  });

  it('plafonne au budget restant en redistribuant exactement (somme == budget, part <= share_i)', () => {
    const uncapped = toMap(
      allocateRefundShares({
        allOrderTickets,
        subtotalAmount,
        discountAmount,
        selectedTicketIds: allOrderTickets.map((t) => t.id),
        budgetRemaining: netBase,
      }),
    );

    for (const budget of [1, 7, 1_001, 15_000, 20_001, 40_000]) {
      const capped = allocateRefundShares({
        allOrderTickets,
        subtotalAmount,
        discountAmount,
        selectedTicketIds: allOrderTickets.map((t) => t.id),
        budgetRemaining: budget,
      });
      expect(capped.reduce((s, a) => s + a.amount, 0)).toBe(budget);
      for (const item of capped) {
        expect(item.amount).toBeGreaterThanOrEqual(0);
        expect(item.amount).toBeLessThanOrEqual(uncapped.get(item.ticketId) ?? 0);
      }
    }
  });

  it('plafonne aussi un sous-ensemble au budget restant', () => {
    const fullSubset = toMap(
      allocateRefundShares({
        allOrderTickets,
        subtotalAmount,
        discountAmount,
        selectedTicketIds: ['t-1', 't-3'],
        budgetRemaining: netBase,
      }),
    );
    const capped = allocateRefundShares({
      allOrderTickets,
      subtotalAmount,
      discountAmount,
      selectedTicketIds: ['t-1', 't-3'],
      budgetRemaining: 5_000,
    });
    expect(capped.reduce((s, a) => s + a.amount, 0)).toBe(5_000);
    for (const item of capped) {
      expect(item.amount).toBeLessThanOrEqual(fullSubset.get(item.ticketId)!);
    }
  });

  it('retourne [] si budgetRemaining <= 0 ou netBase nul', () => {
    const base = {
      allOrderTickets,
      subtotalAmount,
      discountAmount,
      selectedTicketIds: ['t-1'],
    };
    expect(allocateRefundShares({ ...base, budgetRemaining: 0 })).toEqual([]);
    expect(allocateRefundShares({ ...base, budgetRemaining: -50 })).toEqual([]);
    expect(
      allocateRefundShares({
        ...base,
        discountAmount: subtotalAmount,
        budgetRemaining: 10_000,
      }),
    ).toEqual([]);
  });
});
