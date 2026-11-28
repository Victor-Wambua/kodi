import { formatAmount, formatKes } from '../../../shared/money.ts';
import { formatDate, formatDateTime, formatPeriod } from '../../../shared/time.ts';

export { formatAmount, formatDate, formatDateTime, formatKes, formatPeriod };

/** "3 days overdue", "due today", "due in 2 days": always a word and a number, never colour alone. */
export function relativeDays(daysPastDue: number): string {
  if (daysPastDue > 1) return `${daysPastDue} days overdue`;
  if (daysPastDue === 1) return '1 day overdue';
  if (daysPastDue === 0) return 'due today';
  if (daysPastDue === -1) return 'due tomorrow';
  return `due in ${-daysPastDue} days`;
}

export const plural = (n: number, one: string, many = `${one}s`): string =>
  `${n} ${n === 1 ? one : many}`;

export const METHOD_LABEL: Record<string, string> = {
  cash: 'Cash',
  bank: 'Bank',
  mpesa_prompt: 'M-Pesa prompt',
  mpesa_statement: 'M-Pesa statement',
  deposit_offset: 'Deposit kept',
};
