export const memberRoles = ['admin', 'finance', 'developer', 'viewer'] as const;
export type MemberRole = typeof memberRoles[number];
