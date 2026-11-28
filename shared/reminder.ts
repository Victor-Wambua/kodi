import { formatDate } from './time.ts';
import { formatKes } from './money.ts';

/**
 * Reminder and notice drafts. Kodi never sends anything: a person reads the text, changes it if they
 * like and sends it from their own phone. The tone is calm and factual, every overdue draft offers
 * a payment plan, and none mentions legal action. Not legal advice; confirm with a professional.
 */
export interface ReminderInput {
  tenantName: string;
  unitCode: string;
  propertyName: string;
  amountKes: number;
  dueDate: string;
  payHow: string;
  senderName: string;
}

const firstName = (full: string): string => full.trim().split(/\s+/)[0] ?? full;

export function dueSoonDraft(i: ReminderInput): string {
  return [
    `Hello ${firstName(i.tenantName)},`,
    `A reminder that ${formatKes(i.amountKes)} for ${i.unitCode}, ${i.propertyName}, is due on ${formatDate(i.dueDate)}.`,
    i.payHow,
    `If anything makes this month difficult, please tell me before the date so we can talk about it.`,
    `Thank you, ${i.senderName}`,
  ].join('\n\n');
}

export function overdueDraft(i: ReminderInput): string {
  return [
    `Hello ${firstName(i.tenantName)},`,
    `Our records show ${formatKes(i.amountKes)} still open for ${i.unitCode}, ${i.propertyName}. The oldest part was due on ${formatDate(i.dueDate)}.`,
    i.payHow,
    `If you have already paid, please send me the M-Pesa message and I will correct my records. If you cannot pay in full now, I am happy to agree a payment plan with you. Please reply and let us find an amount and dates that work.`,
    `Thank you, ${i.senderName}`,
  ].join('\n\n');
}

export type NoticeKind = 'lease_expiring' | 'rent_review' | 'move_out_acknowledged';

export const NOTICE_TITLE: Record<NoticeKind, string> = {
  lease_expiring: 'Lease ending soon: ask about renewal',
  rent_review: 'Rent review for the next lease term',
  move_out_acknowledged: 'Acknowledging that a tenant is moving out',
};

export interface NoticeInput {
  tenantName: string;
  unitCode: string;
  propertyName: string;
  endDate: string;
  senderName: string;
  newRentKes?: number;
  effectiveDate?: string;
}

export const NOTICE_DISCLAIMER =
  'This is plain-language text to start from. It is not legal advice and it is not a legal notice. Check your lease and the law, and confirm with a professional before relying on it.';

export function noticeDraft(kind: NoticeKind, i: NoticeInput): string {
  const hello = `Hello ${firstName(i.tenantName)},`;
  const sign = `Thank you, ${i.senderName}`;
  switch (kind) {
    case 'lease_expiring':
      return [
        hello,
        `Your lease for ${i.unitCode}, ${i.propertyName}, ends on ${formatDate(i.endDate)}.`,
        `Would you like to stay on? If so, please tell me by a date that suits you and we can talk about the terms for the next period. If you plan to leave, please let me know when, so we can arrange a handover and look at the deposit together.`,
        sign,
      ].join('\n\n');
    case 'rent_review':
      return [
        hello,
        `I would like to talk about the rent for ${i.unitCode} from ${i.effectiveDate ? formatDate(i.effectiveDate) : 'the next lease term'}${i.newRentKes ? `, which I am proposing to set at ${formatKes(i.newRentKes)} a month` : ''}.`,
        `Please tell me what you think. I am glad to explain how I arrived at the figure and to hear your side before anything is agreed.`,
        sign,
      ].join('\n\n');
    case 'move_out_acknowledged':
      return [
        hello,
        `Thank you for telling me that you are moving out of ${i.unitCode}, ${i.propertyName}, on ${formatDate(i.endDate)}.`,
        `Please settle any open balance if you can and let me know a time to walk through the unit together. I will list anything I intend to keep from the deposit, with the reason and the cost of each item, before the deposit is settled.`,
        sign,
      ].join('\n\n');
  }
}
