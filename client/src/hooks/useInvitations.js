import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { api } from '../lib/api'

export function useMyInvitations(enabled = true) {
  return useQuery({
    queryKey: ['invitations'],
    queryFn: () => api.get('/users/me/invitations'),
    refetchInterval: 30_000,
    enabled,
  })
}

export function useAcceptInvitation() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (invitationId) => api.post(`/users/me/invitations/${invitationId}/accept`),
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: ['invitations'] })
      queryClient.invalidateQueries({ queryKey: ['leagues'] })
      // If the response carries league_id, invalidate that league's detail
      // cache so a non-member preview page flips to member view immediately.
      if (result?.league_id) {
        queryClient.invalidateQueries({ queryKey: ['leagues', result.league_id] })
      }
    },
  })
}

export function useDeclineInvitation() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (invitationId) => api.post(`/users/me/invitations/${invitationId}/decline`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['invitations'] })
    },
  })
}

export function useSearchUsers(query) {
  return useQuery({
    queryKey: ['users', 'search', query],
    queryFn: () => api.get(`/users/search?q=${encodeURIComponent(query)}`),
    enabled: query.length >= 2,
    staleTime: 10_000,
  })
}

export function useSendInvitation() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: ({ leagueId, username }) =>
      api.post(`/leagues/${leagueId}/invitations`, { username }),
    onSuccess: (_, variables) => {
      queryClient.invalidateQueries({ queryKey: ['leagues', variables.leagueId, 'invitations'] })
    },
  })
}

export function useSendEmailInvitation() {
  return useMutation({
    mutationFn: ({ leagueId, email }) =>
      api.post(`/leagues/${leagueId}/invitations/email`, { email }),
  })
}

export function useLeagueInvitations(leagueId) {
  return useQuery({
    queryKey: ['leagues', leagueId, 'invitations'],
    queryFn: () => api.get(`/leagues/${leagueId}/invitations`),
    enabled: !!leagueId,
  })
}

// Platform-admin bulk invite. The preview is a separate GET so the
// confirmation can name the real number before anything is sent — and so
// the button can hide itself when there is nobody left to ask.
//
// retry: false on purpose. The endpoint answers 403 for anyone who is not
// both an admin and this league's commissioner, and a 403 is a final
// answer, not a blip worth retrying.
export function useInviteAllPreview(leagueId, enabled) {
  return useQuery({
    queryKey: ['leagues', leagueId, 'inviteAllPreview'],
    queryFn: () => api.get(`/leagues/${leagueId}/invitations/all/preview`),
    enabled: !!leagueId && !!enabled,
    retry: false,
    staleTime: 30_000,
  })
}

export function useInviteAllIKB() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (leagueId) => api.post(`/leagues/${leagueId}/invitations/all`, {}),
    onSuccess: (_, leagueId) => {
      queryClient.invalidateQueries({ queryKey: ['leagues', leagueId, 'invitations'] })
      queryClient.invalidateQueries({ queryKey: ['leagues', leagueId, 'inviteAllPreview'] })
    },
  })
}
