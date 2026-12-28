import type { TransactionContext } from '../../../../infrastructure/database/prisma.service';

export const TICKET_INVENTORY_PORT = Symbol('TICKET_INVENTORY_PORT');

export interface StockQuantityItem {
  ticketTypeId: string;
  quantity: number;
}

export interface TicketInventoryPort {
  /** Atomically increments quantityReserved. Throws (rolls back TX) if stock or status is insufficient. */
  reserveStock(
    tx: TransactionContext,
    items: StockQuantityItem[],
  ): Promise<void>;

  /** Moves quantityReserved -> quantitySold for confirmed paid orders. */
  confirmReservation(
    tx: TransactionContext,
    items: StockQuantityItem[],
  ): Promise<void>;

  /** Decrements quantityReserved (floored at 0) when an order is cancelled or expires. */
  releaseReservation(
    tx: TransactionContext,
    items: StockQuantityItem[],
  ): Promise<void>;

  /**
   * Sells directly from remaining available stock (used for late payments on expired orders
   * whose reservation was already released). Returns false if any item lacks available stock
   * (caller must throw/rollback so partial increments never commit).
   */
  trySellAvailableStock(
    tx: TransactionContext,
    items: StockQuantityItem[],
  ): Promise<boolean>;

  /**
   * Decrements quantitySold (floored at 0) for refunded tickets and puts them back on sale
   * (subject to caller policy: not called when event is cancelled or already ended).
   */
  restockRefunded(
    tx: TransactionContext,
    items: StockQuantityItem[],
  ): Promise<void>;
}
