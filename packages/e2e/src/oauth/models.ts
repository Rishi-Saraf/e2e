/** Lists the models a subscription serves, through the credential's own fetch. */

import { createOAuthFetch } from './fetch.ts';
import { USER_AGENT } from '@e2e-dev/core/lib/internal/client-identity';
import { credentialSource, getProvider, type ProviderId } from './providers.ts';
import type { CredentialStore, SubscriptionModel } from './types.ts';

/** The models `providerId`'s credential serves: its API key when set, as its model constructor reads it, else the stored login; `NOT_LOGGED_IN` without either. */
export async function listModels(providerId: ProviderId, store?: CredentialStore): Promise<SubscriptionModel[]> {
  const provider = getProvider(providerId);
  const fetch = createOAuthFetch(provider, { ...credentialSource(providerId, store), userAgent: USER_AGENT });
  return provider.models(fetch);
}
