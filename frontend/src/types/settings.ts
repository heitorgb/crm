import type { Role } from './auth';

export interface Organization {
  id: string;
  name: string;
}

export interface Member {
  id: string;
  userId: string;
  name: string;
  email: string;
  avatarUrl: string | null;
  role: Role;
  active: boolean;
  storeIds: string[];
  moduleAccessRestricted: boolean;
  canViewUberDeliveries: boolean;
  moduleKeys: string[];
}

export type MemberOption = Pick<Member, 'id' | 'name'>;

export interface CreateMemberInput {
  name: string;
  email: string;
  password?: string;
  role: Role;
}

export interface UpdateMemberInput {
  role?: Role;
  active?: boolean;
  storeIds?: string[];
  moduleAccessRestricted?: boolean;
  canViewUberDeliveries?: boolean;
  moduleKeys?: string[];
}
