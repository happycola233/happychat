import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { PublicUser } from '@shared/types/api'
import { ApiRequestError } from '../api/client'
import * as authApi from '../api/auth'
import { useMessageQueue } from '../store/messageQueue'
import { clearStoredSiteProfiles } from '../api/siteProfiles'
import { removeUserComposerDrafts } from '../store/composerDrafts'

export function useMe() {
  return useQuery<PublicUser | null>({
    queryKey: ['me'],
    queryFn: async () => {
      try {
        return (await authApi.getMe()).user
      } catch (e) {
        // 未登录视为 null，而非错误
        if (e instanceof ApiRequestError && e.status === 401) return null
        throw e
      }
    },
  })
}

export function useLogin() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: authApi.login,
    onSuccess: (data) => qc.setQueryData(['me'], data.user),
  })
}

export function useRegister() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: authApi.register,
    onSuccess: (data) => qc.setQueryData(['me'], data.user),
  })
}

export function useCompletePasswordReset() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: authApi.completePasswordReset,
    onSuccess: (data) => {
      qc.setQueryData(['me'], data.user)
      // 受限会话期间不会读取设置；完成改密后重新获取服务端真值。
      qc.removeQueries({ queryKey: ['settings'] })
    },
  })
}

export function useLogout() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: authApi.logout,
    onSuccess: () => {
      const user = qc.getQueryData<PublicUser | null>(['me'])
      if (user) removeUserComposerDrafts(user.id)
      clearStoredSiteProfiles()
      useMessageQueue.getState().clear()
      qc.setQueryData(['me'], null)
      qc.removeQueries()
    },
  })
}
