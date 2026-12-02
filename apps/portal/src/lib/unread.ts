/** Unread notifications of the signed-in customer, for the navigation (card 36.2). */
import { useQuery } from '@tanstack/react-query';

import { api } from './api';
import { orgId } from './session';

export function useUnreadCount(enabled: boolean): number {
  const org = orgId();
  const inbox = useQuery({
    queryKey: ['notifications', org, 'unread'],
    queryFn: () => api<{ unread: number }>(`/orgs/${org}/notifications?unread=true&limit=1`),
    enabled: enabled && Boolean(org),
    refetchInterval: 60_000,
  });
  return inbox.data?.unread ?? 0;
}
