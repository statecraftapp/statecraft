import { useQuery } from '../../../server/runtime/react';
import { api } from '../../../backend/_generated/api';

export function useAnthropicKeyReady(): {
  loading: boolean;
  ready: boolean;
  hasUserKey: boolean;
  platformKeyConfigured: boolean;
  last4: string | null;
  allowPrivateBaseUrl: boolean;
} {
  const keyInfo = useQuery(api.agentKeys.getAnthropicKeyInfo, {});
  if (keyInfo === undefined) {
    return {
      loading: true,
      ready: false,
      hasUserKey: false,
      platformKeyConfigured: false,
      last4: null,
      allowPrivateBaseUrl: false,
    };
  }
  const ready = keyInfo.hasKey || keyInfo.platformKeyConfigured;
  return {
    loading: false,
    ready,
    hasUserKey: keyInfo.hasKey,
    platformKeyConfigured: keyInfo.platformKeyConfigured,
    last4: keyInfo.last4,
    allowPrivateBaseUrl: keyInfo.allowPrivateBaseUrl,
  };
}
