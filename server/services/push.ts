import webpush from "web-push";
import { storage } from "../storage.js";
import type { PushTransport } from "./notifications.js";
import { pushAllowedForOrg } from "../integrations/gates.js";
import { expoMessageFor, pushMetaFor, type ExpoPushMessage } from "./push-channels.js";

/**
 * Real push delivery — the "message reaches the doctor's pocket" transport.
 *
 * Two channels, chosen by each stored device token's platform:
 *   - "webpush": browser Web Push (the /m PWA + any subscribed browser).
 *     Token = JSON-serialized PushSubscription; signed with our VAPID keys.
 *   - "expo": the native Expo app; token = ExponentPushToken[...], relayed via
 *     Expo's push API.
 *
 * Payloads are CONTENT-FREE (a generic title only — never message text, names,
 * or patient data): Apple/Google/Expo don't sign BAAs for push content, so no
 * PHI may transit them. The app fetches the real content over TLS on open.
 *
 * Dead subscriptions (404/410 from the push service, or 401/403 for one made
 * under a previous push key) are pruned so the token store doesn't accumulate
 * corpses. Every send is bounded by a timeout (PUSH_SEND_TIMEOUT_MS).
 */

export interface PushSenders {
  webPushSend?: (
    subscription: webpush.PushSubscription,
    payload: string,
  ) => Promise<unknown>;
  expoSend?: (messages: ExpoPushMessage[]) => Promise<unknown>;
  /** Give up on one send after this long (default PUSH_SEND_TIMEOUT_MS, 5 s). */
  timeoutMs?: number;
}

/**
 * How long one push send may take before it is abandoned. A push service that
 * accepts the connection and never answers must never hold up the caller —
 * the STAT sweep, an admission request, a code activation (finding 83).
 */
export function pushSendTimeoutMs(): number {
  const n = Number(process.env.PUSH_SEND_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : 5000;
}

/** Reject after `ms` — and stop holding the event loop when the send wins. */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<never>((_, rej) => {
    timer = setTimeout(() => rej(Object.assign(new Error("push send timed out"), { timedOut: true })), ms);
    timer.unref?.();
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

/**
 * The push services a browser subscription can legitimately point at
 * (Chrome/Edge/Android → FCM, Firefox → Mozilla autopush, Safari → Apple,
 * legacy Edge → Windows WNS). Anything else — a loopback address, a private
 * host, a listener that never answers — is refused at registration, so one
 * signed-in user cannot point the server's alerting at an address of their
 * choosing (finding 83).
 */
const WEB_PUSH_HOSTS: readonly RegExp[] = [
  /^fcm\.googleapis\.com$/,
  /^android\.googleapis\.com$/,
  /^updates\.push\.services\.mozilla\.com$/,
  /^(?:[a-z0-9-]+\.)*push\.apple\.com$/,
  /^(?:[a-z0-9-]+\.)*notify\.windows\.com$/,
];
export function isAllowedWebPushEndpoint(endpoint: string): boolean {
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.port !== "" || u.username || u.password) return false;
  return WEB_PUSH_HOSTS.some((re) => re.test(u.hostname.toLowerCase()));
}

/** Is a stored web-push token a JSON subscription on a known push service? */
export function isAllowedWebPushToken(token: string): boolean {
  try {
    const sub = JSON.parse(token) as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
    return typeof sub.endpoint === "string" && isAllowedWebPushEndpoint(sub.endpoint);
  } catch {
    return false;
  }
}

let vapidPublicKey: string | null = null;

/**
 * Configure VAPID once at boot. Keys come from env when provided; otherwise a
 * pair is generated and persisted in the platform org's settings so existing
 * browser subscriptions stay valid across restarts.
 */
export async function initWebPush(): Promise<string | null> {
  try {
    let pub = process.env.VAPID_PUBLIC_KEY ?? null;
    let priv = process.env.VAPID_PRIVATE_KEY ?? null;
    if (!pub || !priv) {
      const platform = await storage().getOrganizationByCode("DOCTURN");
      if (!platform) return null;
      const saved = (await storage().getOrgSetting(platform.id, "vapidKeys")) as
        | { publicKey?: string; privateKey?: string }
        | null;
      if (saved?.publicKey && saved?.privateKey) {
        pub = saved.publicKey;
        priv = saved.privateKey;
      } else {
        const keys = webpush.generateVAPIDKeys();
        pub = keys.publicKey;
        priv = keys.privateKey;
        // updatedBy null = system (boot-time, no user in scope).
        await storage().setOrgSetting(platform.id, "vapidKeys", keys, null);
      }
    }
    webpush.setVapidDetails(
      process.env.VAPID_SUBJECT ?? "mailto:ops@docturn.example",
      pub,
      priv,
    );
    vapidPublicKey = pub;
    return pub;
  } catch (err) {
    console.error("[push] web-push init failed (web push disabled)", err);
    return null;
  }
}

export function getVapidPublicKey(): string | null {
  return vapidPublicKey;
}

const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";

let deadPruned = 0;
/** How many refused / expired push addresses have been dropped since boot. */
export function prunedPushTokenCount(): number {
  return deadPruned;
}

export class LivePushTransport implements PushTransport {
  private readonly webPushSend: NonNullable<PushSenders["webPushSend"]>;
  private readonly expoSend: NonNullable<PushSenders["expoSend"]>;
  private readonly timeoutMs: number | undefined;

  constructor(senders: PushSenders = {}) {
    this.timeoutMs = senders.timeoutMs;
    this.webPushSend =
      senders.webPushSend ??
      ((sub, payload) => webpush.sendNotification(sub, payload, { timeout: this.limit() }));
    this.expoSend =
      senders.expoSend ??
      (async (msgs) =>
        fetch(EXPO_PUSH_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(
            msgs.map((m) => ({ ...m, sound: "default" })),
          ),
          signal: AbortSignal.timeout(this.limit()),
        }));
  }

  private limit(): number {
    return this.timeoutMs ?? pushSendTimeoutMs();
  }

  /**
   * Every device is sent to at once, and each send is bounded by the timeout:
   * one address that never answers neither delays this user's other devices
   * nor holds the caller longer than the timeout.
   */
  async send(userId: number, payload: { title: string }): Promise<void> {
    // Push switched off for the recipient's org (Settings → Integrations):
    // nothing leaves for Apple/Google/Expo. Tokens are kept, so switching it
    // back on resumes delivery without every device re-registering.
    const user = await storage().getUserById(userId);
    if (!user || !(await pushAllowedForOrg(user.organizationId))) return;
    const tokens = await storage().listDeviceTokens(userId);
    const ms = this.limit();
    // Title plus its fixed kind (tag / loud / nav — finding 57). Content-free.
    const body = JSON.stringify({ title: payload.title, ...pushMetaFor(payload.title) });
    const expoBatch: ExpoPushMessage[] = [];
    const expoIds: number[] = [];
    // How each push went is recorded on its device row (alert reachability,
    // findings 55 / 88) and a refusal is logged — the platform and status only,
    // never the payload, the subscription or who it was for.
    const mark = (id: number, ok: boolean) => storage().markDeviceTokenResult(id, ok).catch(() => {});
    const sends: Promise<unknown>[] = [];
    for (const t of tokens) {
      if (t.platform === "webpush") {
        sends.push((async () => {
          try {
            const sub = JSON.parse(t.token) as webpush.PushSubscription;
            await withTimeout(Promise.resolve().then(() => this.webPushSend(sub, body)), ms);
            await mark(t.id, true);
          } catch (err) {
            const status = (err as { statusCode?: number }).statusCode;
            // 404/410: the subscription expired or was revoked. 401/403: it
            // was made under a push key this server no longer signs with (a
            // key change), so it can never be delivered to again — the
            // browser resubscribes under the current key on its next visit
            // (findings 58/94). Ids only in the log.
            if (status === 404 || status === 410 || status === 401 || status === 403) {
              await storage().deleteDeviceToken(userId, t.token).catch(() => {});
              deadPruned++;
              console.warn(`[push] dropped a browser push address the push service refused (${status}); total dropped since start: ${deadPruned}`);
            } else {
              // Kept (it may recover), but marked: the person is not reachable
              // on this device until a push goes through again.
              await mark(t.id, false);
              if ((err as { timedOut?: boolean }).timedOut) {
                console.warn(`[push] a browser push address did not answer within ${ms} ms (user ${userId}); skipped`);
              } else {
                console.warn(`[push] web push delivery failed (status ${typeof status === "number" ? status : "none"})`);
              }
            }
          }
        })());
      } else if (t.platform === "expo") {
        expoBatch.push(expoMessageFor(t.token, payload.title));
        expoIds.push(t.id);
      }
      // Unknown platforms (raw FCM/APNs) are future transports.
    }
    if (expoBatch.length) {
      sends.push((async () => {
        let ok = false;
        let tickets: Array<{ status?: string }> | null = null;
        try {
          const res = await withTimeout(Promise.resolve().then(() => this.expoSend(expoBatch)), ms);
          const r = res as { ok?: boolean; json?: () => Promise<unknown> } | undefined;
          // A fetch Response: its status, and Expo's per-message tickets.
          if (r && typeof r.ok === "boolean") {
            ok = r.ok;
            if (ok && typeof r.json === "function") {
              const body = (await withTimeout(r.json(), ms).catch(() => null)) as { data?: unknown } | null;
              if (body && Array.isArray(body.data)) tickets = body.data as Array<{ status?: string }>;
            }
          } else {
            ok = true; // an injected sender that resolved
          }
        } catch {
          ok = false; /* graceful degradation */
        }
        if (!ok) console.warn("[push] native app push relay failed");
        for (let i = 0; i < expoIds.length; i++) {
          const ticketOk = tickets ? tickets[i]?.status === "ok" : ok;
          await mark(expoIds[i]!, ok && ticketOk);
        }
      })());
    }
    await Promise.allSettled(sends);
  }
}
