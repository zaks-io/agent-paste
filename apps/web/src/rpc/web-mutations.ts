import { createServerFn } from "@tanstack/react-start";

export const createKeyFn = createServerFn({ method: "POST" })
  .validator((input: { name: string }) => input)
  .handler(async ({ data }) => {
    const { createKey } = await import("../server/web-mutations");
    return createKey(data);
  });

export const revokeKeyFn = createServerFn({ method: "POST" })
  .validator((input: { apiKeyId: string }) => input)
  .handler(async ({ data }) => {
    const { revokeKey } = await import("../server/web-mutations");
    return revokeKey(data);
  });

export const saveSettingsFn = createServerFn({ method: "POST" })
  .validator((input: { workspace_name: string; auto_deletion_days: number }) => input)
  .handler(async ({ data }) => {
    const { saveSettings } = await import("../server/web-mutations");
    return saveSettings(data);
  });

export const setLockdownFn = createServerFn({ method: "POST" })
  .validator((input: { scope: string; target_id: string; reason_code: string }) => input)
  .handler(async ({ data }) => {
    const { setLockdown } = await import("../server/web-mutations");
    return setLockdown(data);
  });

export const liftLockdownFn = createServerFn({ method: "POST" })
  .validator((input: { scope: string; target_id?: string }) => input)
  .handler(async ({ data }) => {
    const { liftLockdown } = await import("../server/web-mutations");
    return liftLockdown(data);
  });

export const startCheckoutFn = createServerFn({ method: "POST" })
  .validator((input: { interval: "month" | "year" }) => input)
  .handler(async ({ data }) => {
    const { startCheckout } = await import("../server/web-mutations");
    return startCheckout(data);
  });

export const openPortalFn = createServerFn({ method: "POST" }).handler(async () => {
  const { openPortal } = await import("../server/web-mutations");
  return openPortal();
});

export const claimEphemeralFn = createServerFn({ method: "POST" })
  .validator((input: { claim_token: string; turnstile_token: string }) => input)
  .handler(async ({ data }) => {
    const { claimEphemeral } = await import("../server/web-mutations");
    return claimEphemeral(data);
  });

export const completeAgentAuthClaimFn = createServerFn({ method: "POST" })
  .validator((input: { registration_id?: string; claim_attempt_token?: string; user_code: string }) => input)
  .handler(async ({ data }) => {
    const { completeAgentAuthClaim } = await import("../server/web-mutations");
    return completeAgentAuthClaim(data);
  });
