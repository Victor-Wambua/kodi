/**
 * Allocation: how money is applied to what is owed. Pure and deterministic; the database layer
 * only feeds it rows and stores what it returns.
 *
 * Rule: charges are settled oldest due date first, ties broken by charge id (creation order);
 * money is drawn from payments oldest first, ties broken by payment id. A charge is settled
 * fully before the next one gets anything. Whatever money is left stays as credit.
 */
export interface OpenCharge {
  id: number;
  dueDate: string;
  outstanding: number;
}

export interface AvailablePayment {
  id: number;
  receivedAt: number;
  available: number;
}

export interface Allocation {
  paymentId: number;
  chargeId: number;
  amount: number;
}

export const compareCharges = (a: OpenCharge, b: OpenCharge): number =>
  a.dueDate < b.dueDate ? -1 : a.dueDate > b.dueDate ? 1 : a.id - b.id;

export const comparePayments = (a: AvailablePayment, b: AvailablePayment): number =>
  a.receivedAt - b.receivedAt || a.id - b.id;

export interface Settlement {
  allocations: Allocation[];
  /** Credit still unapplied after settling. */
  creditLeft: number;
  /** Still owed after settling. */
  owedLeft: number;
}

/** Apply every available payment to every open charge, oldest first. Inputs are not modified. */
export function settle(
  charges: readonly OpenCharge[],
  payments: readonly AvailablePayment[],
): Settlement {
  const cs = charges.filter((c) => c.outstanding > 0).sort(compareCharges);
  const ps = payments.filter((p) => p.available > 0).sort(comparePayments);
  const allocations: Allocation[] = [];
  let pi = 0;
  let pLeft = ps[0]?.available ?? 0;
  let owedLeft = 0;
  let creditLeft = 0;
  for (const c of cs) {
    let need = c.outstanding;
    while (need > 0 && pi < ps.length) {
      const take = Math.min(need, pLeft);
      allocations.push({
        paymentId: (ps[pi] as AvailablePayment).id,
        chargeId: c.id,
        amount: take,
      });
      need -= take;
      pLeft -= take;
      if (pLeft === 0) {
        pi += 1;
        pLeft = ps[pi]?.available ?? 0;
      }
    }
    owedLeft += need;
  }
  if (pi < ps.length) {
    creditLeft = pLeft;
    for (let i = pi + 1; i < ps.length; i += 1) creditLeft += (ps[i] as AvailablePayment).available;
  }
  return { allocations, creditLeft, owedLeft };
}

/** One payment against open charges: the shape a cashier sees ("KES 8,000 against KES 15,000"). */
export function allocateOldestFirst(
  charges: readonly OpenCharge[],
  amount: number,
): { allocations: Allocation[]; remainder: number } {
  const { allocations, creditLeft } = settle(charges, [
    { id: 0, receivedAt: 0, available: amount },
  ]);
  return { allocations, remainder: creditLeft };
}
