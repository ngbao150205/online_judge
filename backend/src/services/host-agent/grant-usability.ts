export type GrantUsability = {
  currentUsability: 'USABLE' | 'EXPIRED' | 'CONSUMED' | 'UNUSABLE';
  currentUsabilityCode: string | null;
};

export function calculateGrantUsability(
  status: string,
  consumedAt: Date | null,
  expiresAt: Date,
  authorityCode: string | null,
  now: Date,
): GrantUsability {
  if (consumedAt || status === 'CONSUMED') return { currentUsability: 'CONSUMED', currentUsabilityCode: null };
  if (status === 'EXPIRED' || expiresAt <= now) return { currentUsability: 'EXPIRED', currentUsabilityCode: null };
  if (status !== 'ISSUED') return { currentUsability: 'UNUSABLE', currentUsabilityCode: 'GRANT_NOT_ISSUABLE' };
  return authorityCode
    ? { currentUsability: 'UNUSABLE', currentUsabilityCode: authorityCode }
    : { currentUsability: 'USABLE', currentUsabilityCode: null };
}
