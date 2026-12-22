import { loadSecureFields } from '@purse-eu/web-sdk';
import { getSecureFieldsEnvironment } from './env';

type SecureFieldsModule = Awaited<ReturnType<typeof loadSecureFields>>;

let pending: Promise<SecureFieldsModule> | null = null;

/**
 * The Secure Fields SDK, loaded once per page. `loadSecureFields()` appends a
 * fresh <script> on every call, so loading it again mid-checkout would
 * re-execute the SDK under the live instance; every caller goes through here.
 *
 * The `test` environment is accepted at runtime but absent from the SDK's
 * public types, hence the cast (see env.ts / getSecureFieldsEnvironment).
 */
export function loadSecureFieldsSdk(): Promise<SecureFieldsModule> {
  pending ??= loadSecureFields(
    getSecureFieldsEnvironment() as Parameters<typeof loadSecureFields>[0],
  );
  return pending;
}
