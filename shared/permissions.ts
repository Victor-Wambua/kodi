export const ROLES = ['owner', 'agent', 'caretaker', 'tenant'] as const;
export type Role = (typeof ROLES)[number];

/**
 * What each role may do. The server checks these on every request (`requirePerm`); the web app only
 * reads the same table to decide what to show. Caretakers are additionally limited to the
 * properties assigned to them, and tenants to their own lease: see `server/domain/scope.ts`.
 */
export const PERMISSIONS = {
  'portfolio.view': ['owner', 'agent', 'caretaker'],
  'setup.manage': ['owner', 'agent'],
  'billing.run': ['owner', 'agent'],
  'charge.add': ['owner', 'agent'],
  'charge.waive': ['owner'],
  'payment.record_cash': ['owner', 'agent', 'caretaker'],
  'import.manage': ['owner', 'agent'],
  'exception.resolve': ['owner', 'agent'],
  'latefee.run': ['owner', 'agent'],
  'deposit.receive': ['owner', 'agent'],
  'deposit.deduct': ['owner', 'agent'],
  'deposit.refund': ['owner'],
  'expense.record': ['owner', 'agent'],
  'statement.view': ['owner', 'agent'],
  'statement.close': ['owner', 'agent'],
  'lease.manage': ['owner', 'agent'],
  'audit.view': ['owner', 'agent'],
  'users.manage': ['owner'],
  'tenant.self': ['tenant'],
} as const satisfies Record<string, readonly Role[]>;

export type Permission = keyof typeof PERMISSIONS;

export const can = (role: Role, permission: Permission): boolean =>
  (PERMISSIONS[permission] as readonly Role[]).includes(role);

export const ROLE_LABEL: Record<Role, string> = {
  owner: 'Owner',
  agent: 'Agent',
  caretaker: 'Caretaker',
  tenant: 'Tenant',
};
