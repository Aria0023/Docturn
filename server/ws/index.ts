import { demoPassOk } from "../demo-gate.js";
import { onlineElsewhere, presenceChanged } from "../services/presence.js";
import { ServerResponse, type IncomingMessage, type Server as HttpServer } from "node:http";
import type { RequestHandler } from "express";
import { WebSocketServer, WebSocket } from "ws";
import { storage } from "../storage.js";
import { configureNotifications, type WsFanout } from "../services/notifications.js";
import { getBus, type BusFrame, type RealtimeBus } from "../services/bus.js";
import { demoConnectionId, demoTokenLockedAt, resolveDemoUser } from "../demoAuth.js";
import {
  APP_LOCK_CLOSE_CODE,
  onSessionLocked,
  onSessionsRevoked,
  parseSessionPrincipal,
  resolveImpersonator,
  resolveSessionUser,
  sessionIsBorrowed,
} from "../auth.js";
import { applySessionPolicy, sidHashOf, type SessionEndReason } from "../session-policy.js";
import { upgradeNetworkAllowed } from "../org-security.js";
import { recordDelivered } from "../services/delivery.js";

/**
 * WebSocket server mounted at /ws. On connect it runs the SAME express-session
 * middleware against the upgrade request to resolve the session → userId +
 * organizationId, then stores the socket in a `clients` map keyed by userId.
 * Connections that fail session resolution close with code 1008. All fan-out is
 * tenant-scoped.
 *
 * Session validity is decided by the same rule as HTTP (server/auth.ts
 * resolveSessionUser) for cookie sessions and demo bearer tokens alike: a
 * deactivated account or a session/token issued before the user's last
 * password change never connects, and when a password is changed or reset the
 * hub closes that user's live sockets (code 1008 "session_revoked") except the
 * ones belonging to the session (or token) that made the change.
 *
 * A developer's borrowed (impersonated / managed-org) session is held to the
 * DEVELOPER's credential as well (server/auth.ts resolveImpersonator): it
 * does not connect once the developer's password has changed or the
 * developer was deactivated, and each socket remembers its impersonator so a
 * password change, reset or deactivation of the developer closes the
 * borrowed portals' sockets too — not only the sockets signed in as them.
 *
 * App lock (A.CON-SHO-7): a locked session (or demo token) never connects —
 * the upgrade is closed with 4423 "session_locked" — and locking a session
 * closes its open sockets the same way, so nothing is pushed to a locked tab
 * and nothing it receives can make it re-fetch. 4423 is not 1008: the client
 * keeps its lock screen instead of treating the session as dead.
 *
 * Multi-instance (E1, docs/ENTERPRISE_READINESS.md): the hub holds the
 * sockets of THIS instance only. Every fan-out is delivered locally and then
 * published on the realtime bus (server/services/bus.ts — Postgres
 * LISTEN/NOTIFY when DATABASE_URL is set), and a frame that arrives from
 * another instance is delivered locally only. Session control crosses the
 * same way: a revocation or lock announced here closes the person's sockets
 * on every instance, never only on the one that took the request. Graceful
 * shutdown closes every socket with 1012 "server_restart" — a reconnect-class
 * code the web client retries with backoff (webapp/api-bridge.js), never a
 * sign-out.
 */

/**
 * What a closed socket SAYS, per revocation reason. The three E2 reasons are
 * distinct strings because the web client turns each into a different
 * sentence on the sign-in screen; everything else keeps the long-standing
 * "session_revoked" the client already handles.
 */
const REVOCATION_CLOSE_REASON: Record<string, string> = {
  session_evicted: "session_evicted",
  session_expired: "session_expired",
  sign_out_everywhere: "signed_out_everywhere",
  // A lost/stolen device wiped by an administrator — distinct from the person's
  // own "sign out everywhere" so the sign-in screen can say it was remote.
  remote_wipe: "remote_wipe",
  organization_suspended: "organization_suspended",
  // The account was deactivated / removed — not a password change (finding 97).
  account_deactivated: "account_removed",
  // This one browser session signed out (another tab of it is told so).
  signed_out: "signed_out",
};

/**
 * The close reason per SessionEndReason (session-policy decision at the socket
 * upgrade / re-check). The web client turns each into its own sentence on the
 * sign-in screen (webapp/api-bridge.js SIGNED_OUT_BECAUSE).
 */
const SESSION_END_CLOSE: Record<SessionEndReason, string> = {
  idle_timeout: "session_expired",
  absolute_timeout: "session_expired",
  max_concurrent: "session_evicted",
  sign_out_everywhere: "signed_out_everywhere",
  signed_out: "signed_out",
  remote_wipe: "remote_wipe",
};

/** RFC 6455 "Service Restart": the server is going away; reconnect later. */
export const SERVER_RESTART_CLOSE_CODE = 1012;

export interface WsHubOptions {
  /** The bus to fan out through; defaults to the process bus (getBus()). */
  bus?: RealtimeBus;
}

interface ClientMeta {
  userId: number;
  organizationId: number;
  /** express-session id the socket authenticated with, or a demo token's demoConnectionId(). */
  sessionId: string | null;
  /** The developer behind a borrowed (impersonated / managed-org) session, else null. */
  impersonatorId: number | null;
  isAlive: boolean;
  /** When this socket last had a typing event relayed (throttle clock). */
  typingLastAt: number;
  /** The typing state that was last relayed for this socket. */
  typingLastState: boolean | null;
  /** A typing event held back by the throttle, relayed when the floor passes. */
  typingPending: { conversationId: number; typing: boolean } | null;
  typingTimer: NodeJS.Timeout | null;
  /** The upgrade request, replayed to re-check that the session still stands. */
  req: IncomingMessage;
  /** A re-check is in flight for this socket. */
  rechecking: boolean;
}

const HEARTBEAT_MS = 20_000;
/**
 * How often an open socket's session is re-validated (the same rule as the
 * upgrade): a session that was signed out, expired (idle / absolute), locked
 * or revoked on a path that announced nothing stops receiving frames within
 * this window. WS_SESSION_RECHECK_MS overrides it (tests).
 */
function sessionRecheckMs(): number {
  const raw = Number(process.env.WS_SESSION_RECHECK_MS);
  return Number.isFinite(raw) && raw >= 250 ? raw : 60_000;
}
/** Most message ids one delivery confirmation may carry. */
const DELIVERED_IDS_MAX = 200;
/**
 * Per-socket floor between relayed typing events. A real keyboard produces one
 * typing_start then a typing_stop ~2.5 s later; anything faster is a flood,
 * and every relayed event costs one conversation lookup plus a fan-out.
 */
export const TYPING_MIN_INTERVAL_MS = 500;

/**
 * True when the handshake's Origin is this app's own host. Clients that are
 * not browsers (native shells, scripts) send no Origin and are judged by their
 * session alone. WS_ALLOWED_ORIGINS (comma-separated hosts) admits a front
 * door that serves the page under a different name than the one it forwards.
 */
export function originAllowed(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  let host: string;
  try {
    host = new URL(String(origin)).host.toLowerCase();
  } catch {
    return false;
  }
  if (!host) return false;
  const first = (v: string | string[] | undefined) =>
    (String(Array.isArray(v) ? v[0] : v || "").split(",")[0] ?? "").trim().toLowerCase();
  const own = [first(req.headers.host), first(req.headers["x-forwarded-host"])].filter(Boolean);
  if (own.includes(host)) return true;
  const extra = (process.env.WS_ALLOWED_ORIGINS || "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
  return extra.includes(host);
}

export class WsHub implements WsFanout {
  private wss: WebSocketServer;
  /** userId → set of sockets (a user may have multiple tabs/devices). */
  private clients = new Map<number, Set<WebSocket>>();
  private meta = new WeakMap<WebSocket, ClientMeta>();
  private heartbeat: NodeJS.Timeout | null = null;
  private recheck: NodeJS.Timeout | null = null;
  private unsubscribeRevoker: () => void;
  private unsubscribeLock: () => void;
  private unsubscribeBus: () => void;
  readonly bus: RealtimeBus;

  constructor(
    server: HttpServer,
    private sessionMiddleware: RequestHandler,
    opts: WsHubOptions = {},
  ) {
    this.bus = opts.bus ?? getBus();
    this.wss = new WebSocketServer({ server, path: "/ws" });
    this.wss.on("connection", (ws, req) => this.onConnection(ws, req));
    // Session control announced in THIS process: apply here, then tell the
    // other instances. A frame that comes back from the bus is applied only.
    this.unsubscribeRevoker = onSessionsRevoked((r) => {
      this.applyRevocation(r);
      this.bus.publish({ kind: "revoke", revocation: r });
    });
    this.unsubscribeLock = onSessionLocked((e) => {
      this.closeSessionSockets(e.userId, e.connectionId);
      this.bus.publish({ kind: "lock", userId: e.userId, connectionId: e.connectionId });
    });
    this.unsubscribeBus = this.bus.subscribe((frame) => this.onBusFrame(frame));
    this.startHeartbeat();
  }

  /** A frame from another instance: deliver / apply locally, never re-publish. */
  private onBusFrame(frame: BusFrame): void {
    switch (frame.kind) {
      case "users":
        this.deliverToUsers(frame.userIds, JSON.stringify(frame.message));
        break;
      case "org":
        this.deliverToOrg(frame.orgId, JSON.stringify(frame.message));
        break;
      case "revoke":
        this.applyRevocation(frame.revocation);
        break;
      case "lock":
        this.closeSessionSockets(frame.userId, frame.connectionId);
        break;
    }
  }

  private applyRevocation(r: Parameters<Parameters<typeof onSessionsRevoked>[0]>[0]): void {
    if (r.all) this.closeAllSockets({ exceptSessionId: r.exceptSessionId });
    else {
      this.closeUserSockets(r.userId, {
        ...(r.exceptSessionId ? { exceptSessionId: r.exceptSessionId } : {}),
        ...(r.onlySidHash ? { onlySidHash: r.onlySidHash } : {}),
        closeReason: REVOCATION_CLOSE_REASON[r.reason] ?? "session_revoked",
      });
    }
  }

  private async onConnection(ws: WebSocket, req: IncomingMessage) {
    // A browser attaches the session cookie to a WebSocket opened from ANY
    // site, and the same-origin policy does not apply to WebSockets. So a
    // page on another origin is refused here, before the session is read.
    if (!originAllowed(req)) {
      ws.close(1008, "origin_not_allowed");
      return;
    }
    // A demo by invitation: no pass (or one that ended or was withdrawn), no
    // live frames either.
    if (!(await demoPassOk(req.headers.cookie))) {
      ws.close(1008, "demo_invite_required");
      return;
    }
    const session = await this.resolveSession(req);
    if (session === "locked") {
      ws.close(APP_LOCK_CLOSE_CODE, "session_locked");
      return;
    }
    if (!session) {
      ws.close(1008, "unauthorized");
      return;
    }
    // E2 session policy: refused WITH its reason, so the client can say
    // "you were signed out because you signed in somewhere else".
    if ("ended" in session) {
      ws.close(1008, SESSION_END_CLOSE[session.ended] ?? "session_expired");
      return;
    }
    // The socket may have closed while the session was being read: adding it
    // now would leave a ghost that keeps the user "online" forever.
    if (ws.readyState !== ws.OPEN) return;
    const { userId, organizationId, sessionId, impersonatorId } = session;
    this.meta.set(ws, {
      userId,
      organizationId,
      sessionId,
      impersonatorId,
      isAlive: true,
      typingLastAt: 0,
      typingLastState: null,
      typingPending: null,
      typingTimer: null,
      req,
      rechecking: false,
    });
    // Presence counts the person's OWN sockets only: a developer's borrowed
    // (impersonated / managed-org) session is not that user being here.
    const wasOnline = this.isPresent(userId);
    if (!this.clients.has(userId)) this.clients.set(userId, new Set());
    this.clients.get(userId)!.add(ws);

    ws.send(
      JSON.stringify({
        type: "CONNECTION_ESTABLISHED",
        userId,
        connectionId: `${userId}-${Date.now()}`,
        // The server clock, so screens time STAT countdowns and "x min ago"
        // against it rather than a device clock that may be off (finding 142).
        serverTime: Date.now(),
      }),
    );

    // Presence: announce online to the tenant when the person's first own
    // socket opens.
    if (impersonatorId == null && !wasOnline) presenceChanged();
    if (impersonatorId == null && !wasOnline) {
      this.broadcast(organizationId, {
        type: "USER_PRESENCE_CHANGED",
        userId,
        online: true,
      });
    }

    ws.on("pong", () => {
      const m = this.meta.get(ws);
      if (m) m.isAlive = true;
    });

    ws.on("message", (data) => this.onMessage(ws, data.toString()));
    ws.on("close", () => this.onClose(ws));
    ws.on("error", () => this.onClose(ws));
  }

  private onMessage(ws: WebSocket, raw: string) {
    const m = this.meta.get(ws);
    if (!m) return;
    let msg: { type?: string; conversationId?: unknown; messageIds?: unknown };
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    switch (msg.type) {
      case "PING":
        ws.send(JSON.stringify({ type: "PONG" }));
        break;
      case "typing_start":
      case "typing_stop": {
        // Relay typing intent to the OTHER participants of the conversation —
        // resolved server-side from the sender's own org. Any participant list
        // the client sends is ignored: it used to be trusted verbatim, which
        // let a socket push typing events to any user in any tenant.
        // A borrowed (read-only view-as) socket never shows the person typing.
        if (m.impersonatorId != null) break;
        const conversationId = msg.conversationId;
        if (!Number.isInteger(conversationId) || (conversationId as number) <= 0) break;
        const typing = msg.type === "typing_start";
        // Throttle BEFORE the lookup so a flood never amplifies into database
        // reads or fan-out. A start→stop transition always gets through once,
        // so a peer is never left showing "typing…" because the stop was dropped.
        const now = Date.now();
        const stopAfterStart = !typing && m.typingLastState === true;
        const wait = TYPING_MIN_INTERVAL_MS - (now - m.typingLastAt);
        if (wait > 0 && !stopAfterStart) {
          // Held, not dropped: the LATEST state is relayed once the floor has
          // passed (one timer per socket, so a flood still costs one lookup
          // per interval). Dropping it lost the indicator for a follow-up
          // message started right after a send — the client says "typing"
          // once and never repeats it.
          m.typingPending = { conversationId: conversationId as number, typing };
          if (!m.typingTimer) {
            m.typingTimer = setTimeout(() => {
              m.typingTimer = null;
              const p = m.typingPending;
              m.typingPending = null;
              if (!p || ws.readyState !== WebSocket.OPEN) return;
              m.typingLastAt = Date.now();
              m.typingLastState = p.typing;
              void this.relayTyping(m, p.conversationId, p.typing);
            }, wait);
            m.typingTimer.unref?.();
          }
          break;
        }
        // Relayed now: anything held is superseded by this newer state.
        m.typingPending = null;
        if (m.typingTimer) { clearTimeout(m.typingTimer); m.typingTimer = null; }
        m.typingLastAt = now;
        m.typingLastState = typing;
        void this.relayTyping(m, conversationId as number, typing);
        break;
      }
      case "messages_delivered": {
        // This device confirms it received these messages (it got their
        // MESSAGE_RECEIVED frames): the sender's "Sent" becomes "Delivered".
        // Only the person's OWN device counts — never a developer's borrowed
        // session — and only rows that are really theirs change (storage).
        if (m.impersonatorId != null || !Array.isArray(msg.messageIds)) break;
        const ids = Array.from(
          new Set(
            (msg.messageIds as unknown[]).filter(
              (n): n is number => typeof n === "number" && Number.isInteger(n) && n > 0 && n <= 2_147_483_647,
            ),
          ),
        ).slice(0, DELIVERED_IDS_MAX);
        if (ids.length) void recordDelivered(m.organizationId, m.userId, ids).catch(() => {});
        break;
      }
      default:
        break;
    }
  }

  /** Org-scoped lookup; the sender must be a member; fan out to the rest. */
  private async relayTyping(m: ClientMeta, conversationId: number, typing: boolean) {
    try {
      const convo = await storage().getConversation(m.organizationId, conversationId);
      if (!convo || !convo.participantIds.includes(m.userId)) return;
      this.sendToUsers(
        convo.participantIds.filter((id) => id !== m.userId),
        { type: "user_typing", userId: m.userId, conversationId, typing },
      );
    } catch {
      /* a failed lookup drops the event — typing is best-effort */
    }
  }

  private onClose(ws: WebSocket) {
    const m = this.meta.get(ws);
    if (!m) return;
    const set = this.clients.get(m.userId);
    set?.delete(ws);
    if (m.typingTimer) { clearTimeout(m.typingTimer); m.typingTimer = null; }
    this.meta.delete(ws);
    if (!set || set.size === 0) this.clients.delete(m.userId);
    // Offline when the person's last OWN socket closes (a borrowed socket
    // closing changes nothing).
    if (m.impersonatorId == null && !this.isPresent(m.userId)) {
      presenceChanged();
      // Still connected to another server (a second device)? Then they are
      // not offline. If that cannot be read, say offline as before.
      const { userId, organizationId } = m;
      void onlineElsewhere(organizationId)
        .catch(() => [] as number[])
        .then((others) => {
          if (others.includes(userId) || this.isPresent(userId)) return;
          this.broadcast(organizationId, { type: "USER_PRESENCE_CHANGED", userId, online: false });
        });
    }
  }

  /** Everyone this server holds a live socket of their own for (the shared presence list). */
  ownPresence(): Array<{ userId: number; organizationId: number }> {
    const out: Array<{ userId: number; organizationId: number }> = [];
    for (const [userId, set] of this.clients) {
      for (const ws of set) {
        const m = this.meta.get(ws);
        if (m && m.impersonatorId == null && ws.readyState === WebSocket.OPEN) {
          out.push({ userId, organizationId: m.organizationId });
          break;
        }
      }
    }
    return out;
  }

  /** Does this user hold at least one registered socket of their own (not a borrowed one)? */
  private isPresent(userId: number): boolean {
    const set = this.clients.get(userId);
    if (!set) return false;
    for (const ws of set) {
      const m = this.meta.get(ws);
      if (m && m.impersonatorId == null) return true;
    }
    return false;
  }

  /**
   * Who in `orgId` is online right now: users holding a live socket of their
   * own on this instance (A.CON comms-account #13). Ascending ids.
   */
  onlineUserIds(orgId: number): number[] {
    const out: number[] = [];
    for (const [userId, set] of this.clients) {
      for (const ws of set) {
        const m = this.meta.get(ws);
        if (m && m.organizationId === orgId && m.impersonatorId == null && ws.readyState === WebSocket.OPEN) {
          out.push(userId);
          break;
        }
      }
    }
    return out.sort((a, b) => a - b);
  }

  /** Resolve the session by replaying the session middleware on the upgrade req. */
  private async resolveSession(
    req: IncomingMessage,
    /** A periodic re-check of an open socket: looks, never counts as activity. */
    recheck = false,
  ): Promise<
    | { userId: number; organizationId: number; sessionId: string | null; impersonatorId: number | null }
    /** E2: the session policy ended this session; the reason is the close reason. */
    | { ended: SessionEndReason }
    | "locked"
    | null
  > {
    // Demo-token auth (side-by-side console): the socket carries ?token=<t> so a
    // pane authenticates without the shared session cookie. Check it first.
    // Same rule as a cookie session (resolveDemoUser → resolveSessionUser): a
    // token issued before the user's last password change, or of a
    // deactivated account, does not connect.
    try {
      const url = new URL(req.url ?? "", "http://localhost");
      const token = url.searchParams.get("token");
      if (token) {
        const user = await resolveDemoUser(token);
        if (user) {
          if (demoTokenLockedAt(token) != null) return "locked";
          return {
            userId: user.id,
            organizationId: user.organizationId,
            sessionId: demoConnectionId(token),
            impersonatorId: null, // a token is never a borrowed session
          };
        }
      }
    } catch {
      /* fall through to cookie session */
    }
    return new Promise((resolve) => {
      // A re-check replays the middleware on the SAME upgrade request:
      // express-session skips a request that already carries a session, so
      // the previous read is dropped first (nothing is ever saved from here —
      // the response below is never ended, so a re-check does not extend the
      // session's idle window either).
      const replay = req as unknown as { session?: unknown; sessionID?: unknown };
      delete replay.session;
      delete replay.sessionID;
      // A real ServerResponse gives express-session the methods it wraps
      // (setHeader/end/on) without us mocking them.
      const res = new ServerResponse(req);
      this.sessionMiddleware(req as never, res as never, async () => {
        try {
          const r = req as {
            session?: {
              passport?: { user?: unknown };
              appLock?: { userId?: number; at?: number };
              impersonatorId?: number;
              impersonatorPg?: number;
            };
            sessionID?: string;
          };
          // ONE rule for "is this session still signed in" — shared with
          // Passport's deserializeUser, so the realtime feed can never outlive
          // the HTTP session (deactivation, password change/reset)…
          const principal = parseSessionPrincipal(r.session?.passport?.user);
          // (A borrowed session alone resolves in a suspended organization.)
          const user = await resolveSessionUser(r.session?.passport?.user, {
            borrowed: sessionIsBorrowed(r.session),
          });
          if (!user) return resolve(null);
          // …including, for a borrowed session, the developer behind it.
          const imp = await resolveImpersonator(r.session, principal?.iat ?? 0);
          if (imp.state === "revoked") return resolve(null);
          // A locked session gets no realtime feed (A.CON-SHO-7).
          if (r.session?.appLock?.userId === user.id) return resolve("locked");
          // E2 session policy: a session the HTTP gate would end (evicted by
          // the org's maximum-concurrent rule, or past its absolute maximum)
          // gets no socket either — and is told which it was.
          const ua = (req as { headers?: Record<string, unknown> }).headers?.["user-agent"];
          const decision = await applySessionPolicy({
            user,
            sid: r.sessionID ?? null,
            issuedAt: principal?.iat ?? null,
            borrowed: imp.state === "ok",
            userAgent: typeof ua === "string" ? ua.slice(0, 512) : null,
            ...(recheck ? { touch: false } : {}),
          });
          if (decision.endedBecause) return resolve({ ended: decision.endedBecause });
          // The organization's network allow-list (server/org-security.ts)
          // applies to the socket as it does to every HTTP request; the
          // operator's borrowed session is exempt there and here.
          if (imp.state !== "ok" && !(await upgradeNetworkAllowed(user.organizationId, req))) return resolve(null);
          resolve({
            userId: user.id,
            organizationId: user.organizationId,
            sessionId: r.sessionID ?? null,
            impersonatorId: imp.state === "ok" ? imp.developer.id : null,
          });
        } catch {
          resolve(null);
        }
      });
    });
  }

  /**
   * Close every live socket of a user (1008 "session_revoked") — the sockets
   * signed in AS them and the sockets of every borrowed (impersonated /
   * managed-org) session they opened as a developer — optionally sparing the
   * sockets of one session, the one that changed the password.
   * Returns how many sockets were closed.
   */
  /**
   * Close every live socket on this instance (1008 "session_revoked") — the
   * operator's "Sign out all" — sparing only the operator's own session.
   */
  closeAllSockets(opts: { exceptSessionId?: string } = {}): number {
    let closed = 0;
    for (const set of [...this.clients.values()]) {
      for (const ws of [...set]) {
        const m = this.meta.get(ws);
        if (m && opts.exceptSessionId && m.sessionId === opts.exceptSessionId) continue;
        try {
          ws.close(1008, "session_revoked");
        } catch {
          ws.terminate();
        }
        closed++;
      }
    }
    return closed;
  }

  closeUserSockets(
    userId: number,
    opts: { exceptSessionId?: string; onlySidHash?: string; closeReason?: string } = {},
  ): number {
    let closed = 0;
    for (const set of [...this.clients.values()]) {
      for (const ws of [...set]) {
        const m = this.meta.get(ws);
        if (!m || (m.userId !== userId && m.impersonatorId !== userId)) continue;
        if (opts.exceptSessionId && m.sessionId === opts.exceptSessionId) continue;
        // E2: one named session only. The plain session id never travels on
        // the bus, so the socket's own id is hashed to compare.
        if (opts.onlySidHash && (!m.sessionId || sidHashOf(m.sessionId) !== opts.onlySidHash)) continue;
        try {
          ws.close(1008, opts.closeReason ?? "session_revoked");
        } catch {
          ws.terminate();
        }
        closed++;
      }
    }
    return closed;
  }

  /** Close the sockets of ONE session (it was locked): 4423 "session_locked". */
  closeSessionSockets(userId: number, sessionId: string): number {
    const set = this.clients.get(userId);
    if (!set) return 0;
    let closed = 0;
    for (const ws of [...set]) {
      if (this.meta.get(ws)?.sessionId !== sessionId) continue;
      try {
        ws.close(APP_LOCK_CLOSE_CODE, "session_locked");
      } catch {
        ws.terminate();
      }
      closed++;
    }
    return closed;
  }

  private startHeartbeat() {
    this.heartbeat = setInterval(() => {
      for (const set of this.clients.values()) {
        for (const ws of set) {
          const m = this.meta.get(ws);
          if (!m) continue;
          if (!m.isAlive) {
            ws.terminate();
            continue;
          }
          m.isAlive = false;
          try {
            ws.ping();
          } catch {
            /* ignore */
          }
        }
      }
    }, HEARTBEAT_MS);
    this.heartbeat.unref?.();
    this.recheck = setInterval(() => void this.recheckSessions(), sessionRecheckMs());
    this.recheck.unref?.();
  }

  /**
   * Re-validate every open socket's session with the rule the upgrade used.
   * A socket whose session no longer stands is closed exactly as a new
   * connection from it would be refused: 4423 when locked, 1008 with the
   * policy's reason when the session policy ended it, 1008 "unauthorized"
   * when it is simply gone (signed out, idle-expired, account deactivated).
   * A different person behind the same cookie (signed out, someone else
   * signed in) is refused too. A failed check closes nothing.
   */
  private async recheckSessions(): Promise<void> {
    const sockets: WebSocket[] = [];
    for (const set of this.clients.values()) for (const ws of set) sockets.push(ws);
    for (const ws of sockets) {
      const m = this.meta.get(ws);
      if (!m || m.rechecking || ws.readyState !== WebSocket.OPEN) continue;
      m.rechecking = true;
      try {
        const now = await this.resolveSession(m.req, true);
        if (!this.meta.has(ws) || ws.readyState !== WebSocket.OPEN) continue;
        if (now === "locked") ws.close(APP_LOCK_CLOSE_CODE, "session_locked");
        else if (!now) ws.close(1008, "unauthorized");
        else if ("ended" in now) ws.close(1008, SESSION_END_CLOSE[now.ended] ?? "session_expired");
        else if (now.userId !== m.userId) ws.close(1008, "unauthorized");
      } catch {
        /* could not check (a database blip): the socket stays, checked again next time */
      } finally {
        m.rechecking = false;
      }
    }
  }

  // ── WsFanout ───────────────────────────────────────────────────────────────
  // Local delivery first, then the bus for the other instances' sockets.
  sendToUsers(userIds: number[], message: unknown) {
    this.deliverToUsers(userIds, JSON.stringify(message));
    this.bus.publish({ kind: "users", userIds: [...new Set(userIds)], message });
  }

  broadcast(orgId: number, message: unknown) {
    this.deliverToOrg(orgId, JSON.stringify(message));
    this.bus.publish({ kind: "org", orgId, message });
  }

  private deliverToUsers(userIds: number[], payload: string) {
    for (const uid of new Set(userIds)) {
      const set = this.clients.get(uid);
      if (!set) continue;
      for (const ws of set) {
        if (ws.readyState === WebSocket.OPEN) ws.send(payload);
      }
    }
  }

  private deliverToOrg(orgId: number, payload: string) {
    for (const set of this.clients.values()) {
      for (const ws of set) {
        const m = this.meta.get(ws);
        if (m?.organizationId === orgId && ws.readyState === WebSocket.OPEN) {
          ws.send(payload);
        }
      }
    }
  }

  /**
   * Graceful shutdown: close every socket with 1012 "server_restart" so the
   * clients reconnect (to a sibling instance, or to this one after the
   * restart) with backoff instead of signing out. Returns how many.
   */
  closeForRestart(): number {
    let closed = 0;
    for (const set of [...this.clients.values()]) {
      for (const ws of [...set]) {
        try {
          ws.close(SERVER_RESTART_CLOSE_CODE, "server_restart");
        } catch {
          ws.terminate();
        }
        closed++;
      }
    }
    return closed;
  }

  /**
   * Live, authenticated sockets on THIS instance right now, and how many
   * distinct users hold them (developer console → System health).
   */
  stats(): { connections: number; users: number } {
    let connections = 0;
    for (const set of this.clients.values()) connections += set.size;
    return { connections, users: this.clients.size };
  }

  close() {
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.recheck) clearInterval(this.recheck);
    this.unsubscribeRevoker();
    this.unsubscribeLock();
    this.unsubscribeBus();
    this.wss.close();
    if (liveHub === this) liveHub = null;
  }
}

/** The hub serving this process (null until attached, and after close). */
let liveHub: WsHub | null = null;

/**
 * This instance's live socket count, or null when no hub is attached (e.g. a
 * process serving HTTP only) — never a made-up number.
 */
export function liveSocketStats(): { connections: number; users: number } | null {
  return liveHub ? liveHub.stats() : null;
}

/**
 * Who in `orgId` holds a live socket of their own right now, or null when no
 * hub is attached (nobody can be said to be online — never a guess).
 */
export function liveOnlineUserIds(orgId: number): number[] | null {
  return liveHub ? liveHub.onlineUserIds(orgId) : null;
}

/** The same, plus the people other servers hold a socket for. */
export async function onlineUserIdsEverywhere(orgId: number): Promise<number[] | null> {
  if (!liveHub) return null;
  const here = liveHub.onlineUserIds(orgId);
  // If the shared list cannot be read, this server's own view still stands.
  const there = await onlineElsewhere(orgId).catch(() => [] as number[]);
  return [...new Set([...here, ...there])].sort((a, b) => a - b);
}

/**
 * The hub's socket count plus the bus it fans out through, for the cluster
 * view; null when no hub is attached.
 */
export function liveHubBus(): RealtimeBus | null {
  return liveHub ? liveHub.bus : null;
}

/** Close every socket of the live hub with 1012 (graceful shutdown); 0 when none. */
export function closeLiveSocketsForRestart(): number {
  return liveHub ? liveHub.closeForRestart() : 0;
}

/** Attach a WS hub to the HTTP server and route notifications through it. */
export function attachWebSocket(
  server: HttpServer,
  sessionMiddleware: RequestHandler,
  opts: WsHubOptions = {},
): WsHub {
  const hub = new WsHub(server, sessionMiddleware, opts);
  configureNotifications({ ws: hub });
  liveHub = hub;
  return hub;
}
