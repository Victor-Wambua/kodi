import type { Clock } from '../../shared/time.ts';
import type { Role } from '../../shared/permissions.ts';
import type { Db } from '../db/core.ts';

export interface Actor {
  id: number | null;
  name: string;
  role: Role;
  tenantId: number | null;
  /** Properties a caretaker is limited to; null means all. */
  propertyIds: number[] | null;
}

/** Everything a domain function needs. Time and the actor are explicit; nothing reads a global clock. */
export interface Ctx {
  db: Db;
  now: Clock;
  actor: Actor;
  requestId: string;
}

export const SYSTEM_ACTOR: Actor = {
  id: null,
  name: 'System',
  role: 'owner',
  tenantId: null,
  propertyIds: null,
};
