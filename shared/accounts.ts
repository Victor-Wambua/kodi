/** The chart of accounts: a handful of accounts, because the ledger only has to explain rent. */
export const ACCOUNTS = {
  cash: '1000',
  receivable: '1100',
  deposits: '2000',
  credits: '2100',
  ownerRemittances: '3000',
  rentIncome: '4000',
  serviceIncome: '4100',
  waterIncome: '4200',
  lateFeeIncome: '4300',
  otherIncome: '4900',
  waivers: '4950',
  expenses: '5000',
  commission: '5100',
} as const;

export type AccountId = (typeof ACCOUNTS)[keyof typeof ACCOUNTS];

export const ACCOUNT_NAME: Record<AccountId, string> = {
  '1000': 'Cash and M-Pesa held',
  '1100': 'Rent receivable',
  '2000': 'Tenant deposits held',
  '2100': 'Tenant credits (money received, not yet applied)',
  '3000': 'Remitted to owner',
  '4000': 'Rent income',
  '4100': 'Service charge income',
  '4200': 'Water income',
  '4300': 'Late fee income',
  '4900': 'Other income (deposit deductions)',
  '4950': 'Waivers and write-offs',
  '5000': 'Expenses',
  '5100': 'Agent commission',
};

/** Normal balance side: assets and expenses are debit accounts; liabilities and income are credit accounts. */
export const DEBIT_NORMAL: ReadonlySet<AccountId> = new Set<AccountId>([
  ACCOUNTS.cash,
  ACCOUNTS.receivable,
  ACCOUNTS.ownerRemittances,
  ACCOUNTS.waivers,
  ACCOUNTS.expenses,
  ACCOUNTS.commission,
]);

export const INCOME_FOR_KIND = {
  rent: ACCOUNTS.rentIncome,
  service: ACCOUNTS.serviceIncome,
  water: ACCOUNTS.waterIncome,
  other: ACCOUNTS.otherIncome,
  late_fee: ACCOUNTS.lateFeeIncome,
} as const;
