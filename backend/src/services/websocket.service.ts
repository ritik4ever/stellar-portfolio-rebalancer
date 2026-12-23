import { WebSocketServer, WebSocket } from "ws";
import {
  WSMessageSchema,
  PROTOCOL_VERSION,
  type WSSessionMetadata,
  HEARTBEAT_INTERVAL_MS,
  RECONNECT_MAX_ATTEMPTS,
  RECONNECT_SUGGESTED_BACKOFF_MS,
} from "../types/websocket.js";
import { verifyAccessTokenForWebSocketAsync } from "../middleware/requireJwt.js";
import { getAuthConfig } from "./authService.js";
import {
  tokenRevocationService,
  type RevocationEvent,
} from "./tokenRevocation.js";
import { logger } from "../utils/logger.js";
import { ReflectorService } from "./reflector.js";

interface ExtWebSocket extends WebSocket {
  isAlive: boolean;
  isSubscribed?: boolean;
  userId?: string;
  tokenHash?: string;
  sessionMetadata?: WSSessionMetadata;
  messageTimestamps?: number[];
  isRevoking?: boolean;
}

export interface WebSocketRateLimitConfig {
  enabled: boolean;
  maxMessagesPerWindow: number;
  windowMs: number;
}

let wsRateLimitConfig: WebSocketRateLimitConfig = {
  enabled: true,
  maxMessagesPerWindow: 10,
  windowMs: 1000,
};

export function getWebSocketRateLimitConfig(): WebSocketRateLimitConfig {
  return { ...wsRateLimitConfig };
}

export function setWebSocketRateLimitConfig(
  config: Partial<WebSocketRateLimitConfig>,
): WebSocketRateLimitConfig {
  wsRateLimitConfig = { ...wsRateLimitConfig, ...config };
  return getWebSocketRateLimitConfig();
}

let attachedServer: WebSocketServer | null = null;

export function getWebSocketServer(): WebSocketServer | null {
  return attachedServer;
}

interface PortfolioEventPayload {
  portfolioId: string;
  event: string;
  userId?: string;
  data?: Record<string, unknown>;
}

function sendWsMessage(ws: WebSocket, message: Record<string, unknown>): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  ws.send(
    JSON.stringify({
      ...message,
      version: PROTOCOL_VERSION,
      timestamp: Date.now(),
    }),
  );
}

function closeRevokedClient(client: ExtWebSocket, reason: string): void {
  if (client.isRevoking) return;
  if (client.readyState === WebSocket.CLOSED || client.readyState === WebSocket.CLOSING) {
    return;
  }
  client.isRevoking = true;
  client.isSubscribed = false;
  logger.warn("[WS] Closing connection due to token revocation", {
    userId: client.userId,
    reason,
  });
  client.close(1008, reason);
}

export function broadcastPortfolioEvent(payload: PortfolioEventPayload): void {
  if (!attachedServer) return;
  const message = JSON.stringify({
    type: "portfolio_update",
    version: PROTOCOL_VERSION,
    portfolioId: payload.portfolioId,
    event: payload.event,
    data: payload.data ?? {},
    timestamp: new Date().toISOString(),
  });

  attachedServer.clients.forEach((ws) => {
    const client = ws as ExtWebSocket;
    if (ws.readyState !== WebSocket.OPEN || client.isRevoking) return;
    if (!client.isSubscribed) return;
    if (payload.userId && client.userId !== payload.userId) return;
    ws.send(message);
  });
}

function extractTokenFromRequest(req: any): string | null {
  const authHeader = req.headers?.authorization;
  if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
    return authHeader.slice(7);
  }
  const url = new URL(req.url || "", "ws://localhost");
  return url.searchParams.get("token");
}

export const initRobustWebSocket = (wss: WebSocketServer) => {
  attachedServer = wss;
  const authConfig = getAuthConfig();

  const unsubscribeRevocation = tokenRevocationService.onRevocation(
    (event: RevocationEvent) => {
      wss.clients.forEach((ws) => {
        const client = ws as ExtWebSocket;
        if (event.scope === "token" && client.tokenHash === event.tokenHash) {
          closeRevokedClient(client, "Token revoked");
        } else if (
          event.scope === "user" &&
          client.userId === event.userAddress
        ) {
          closeRevokedClient(client, "User sessions revoked");
        }
      });
    },
  );

  const interval = setInterval(() => {
    wss.clients.forEach((ws) => {
      const client = ws as ExtWebSocket;
      if (client.isRevoking) return;

      if (client.sessionMetadata) {
        const now = Date.now();
        if (now >= client.sessionMetadata.tokenExpiryTimestamp * 1000) {
          logger.info("[WS] Terminating connection — token expired", {
            userId: client.userId,
            expiredAt: client.sessionMetadata.tokenExpiresAt,
          });
          ws.close(
            1008,
            `Token expired at ${client.sessionMetadata.tokenExpiresAt}`,
          );
          return;
        }
      }

      if (authConfig.enabled && (client.tokenHash || client.userId)) {
        void Promise.all([
          client.tokenHash
            ? tokenRevocationService.isRevoked(client.tokenHash)
            : Promise.resolve(false),
          client.userId
            ? tokenRevocationService.isUserRevoked(client.userId)
            : Promise.resolve(false),
        ])
          .then(([tokenRevoked, userRevoked]) => {
            if (tokenRevoked || userRevoked) {
              closeRevokedClient(client, "Token revoked");
            }
          })
          .catch(() => {});
      }

      if (client.isAlive === false) {
        logger.info("[WS] Terminating inactive connection", {
          userId: client.userId,
        });
        return ws.terminate();
      }

      client.isAlive = false;
      ws.ping();
      if (client.isSubscribed) {
        sendWsMessage(ws, {
          type: "HEARTBEAT",
          payload: {
            serverTime: Date.now(),
            heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
            reconnectPolicy: {
              maxAttempts: RECONNECT_MAX_ATTEMPTS,
              suggestedBackoffMs: RECONNECT_SUGGESTED_BACKOFF_MS,
            },
          },
        });
      }
    });
  }, HEARTBEAT_INTERVAL_MS);

  const PRICE_BROADCAST_INTERVAL_MS = 30_000;
  const reflectorService = new ReflectorService();
  const priceBroadcastInterval = setInterval(async () => {
    if (!attachedServer || attachedServer.clients.size === 0) return;
    try {
      const { prices, feedMeta } =
        await reflectorService.getCurrentPricesWithMeta();
      const message = JSON.stringify({
        type: "PRICE_UPDATE",
        version: PROTOCOL_VERSION,
        payload: { prices, feedMeta },
        timestamp: Date.now(),
      });
      attachedServer.clients.forEach((ws) => {
        const client = ws as ExtWebSocket;
        if (ws.readyState !== WebSocket.OPEN || client.isRevoking) return;
        if (!client.isSubscribed) return;
        ws.send(message);
      });
    } catch (err) {
      logger.warn("[WS] Price broadcast failed", { error: String(err) });
    }
  }, PRICE_BROADCAST_INTERVAL_MS);

  wss.on("close", () => {
    unsubscribeRevocation();
    clearInterval(interval);
    clearInterval(priceBroadcastInterval);
    attachedServer = null;
  });

  wss.on("connection", (ws: WebSocket, req: any) => {
    const extWs = ws as ExtWebSocket;
    extWs.isAlive = true;

    void (async () => {
      if (authConfig.enabled) {
        const token = extractTokenFromRequest(req);
        const verification = await verifyAccessTokenForWebSocketAsync(
          token ?? "",
        );

        if (!verification.ok) {
          logger.warn("[WS] Connection rejected — auth failed", {
            reason: verification.reason,
            message: verification.message,
          });
          ws.close(1008, `Authentication failed: ${verification.message}`);
          return;
        }

        extWs.userId = verification.payload.sub;
        extWs.tokenHash = verification.tokenHash;
        extWs.sessionMetadata = {
          userId: verification.payload.sub,
          authenticatedAt: new Date().toISOString(),
          tokenExpiresAt: verification.expiresAt.toISOString(),
          tokenExpiryTimestamp: Math.floor(verification.expiresAt.getTime() / 1000),
        };
      } else {
        const requestUrl = req.url ?? "";
        const wsUrl = new URL(requestUrl, "ws://localhost");
        extWs.userId = wsUrl.searchParams.get("userId") ?? undefined;
      }

      if (ws.readyState !== WebSocket.OPEN) return;

      ws.send(
        JSON.stringify({
          type: "CONNECTION_ACK",
          message: "Validation and Monitoring Active",
          version: PROTOCOL_VERSION,
          payload: {
            heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
            reconnectPolicy: {
              maxAttempts: RECONNECT_MAX_ATTEMPTS,
              suggestedBackoffMs: RECONNECT_SUGGESTED_BACKOFF_MS,
            },
          },
          sessionMetadata: extWs.sessionMetadata
            ? {
                authenticatedAt: extWs.sessionMetadata.authenticatedAt,
                tokenExpiresAt: extWs.sessionMetadata.tokenExpiresAt,
              }
            : undefined,
        }),
      );
    })();

    ws.on("pong", () => {
      extWs.isAlive = true;
    });

    ws.on("message", async (rawData) => {
      if (extWs.isRevoking) return;
      extWs.isAlive = true;

      const rateConfig = getWebSocketRateLimitConfig();
      if (rateConfig.enabled) {
        const now = Date.now();
        extWs.messageTimestamps = (extWs.messageTimestamps ?? []).filter(
          (t) => now - t < rateConfig.windowMs,
        );
        if (extWs.messageTimestamps.length >= rateConfig.maxMessagesPerWindow) {
          ws.close(1008, "Rate limit exceeded");
          return;
        }
        extWs.messageTimestamps.push(now);
      }

      if (authConfig.enabled && extWs.sessionMetadata) {
        const now = Date.now();
        if (now >= extWs.sessionMetadata.tokenExpiryTimestamp * 1000) {
          ws.close(
            1008,
            `Token expired at ${extWs.sessionMetadata.tokenExpiresAt}`,
          );
          return;
        }

        const [tokenRevoked, userRevoked] = await Promise.all([
          extWs.tokenHash
            ? tokenRevocationService.isRevoked(extWs.tokenHash)
            : Promise.resolve(false),
          extWs.userId
            ? tokenRevocationService.isUserRevoked(extWs.userId)
            : Promise.resolve(false),
        ]);

        if (tokenRevoked || userRevoked) {
          closeRevokedClient(extWs, "Token revoked");
          return;
        }
      }

      try {
        const parsed = JSON.parse(rawData.toString());
        const validated = WSMessageSchema.parse(parsed);

        switch (validated.type) {
          case "PING":
            sendWsMessage(ws, { type: "PONG" });
            break;
          case "PONG":
            break;
          case "SUBSCRIBE":
            extWs.isSubscribed = true;
            sendWsMessage(ws, {
              type: "SUBSCRIBED",
              payload: {
                serverTime: Date.now(),
                heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
                reconnectPolicy: {
                  maxAttempts: RECONNECT_MAX_ATTEMPTS,
                  suggestedBackoffMs: RECONNECT_SUGGESTED_BACKOFF_MS,
                },
                subscribed: true,
              },
            });
            break;
          default:
            sendWsMessage(ws, {
              type: "ERROR",
              payload: `Unsupported message type: ${validated.type}. Expected PING or SUBSCRIBE.`,
            });
        }
      } catch {
        sendWsMessage(ws, {
          type: "ERROR",
          payload: `Incompatible version or format. Use v${PROTOCOL_VERSION}`,
        });
      }
    });

    ws.on("close", (_code, reason) => {
      logger.info("[WS] Client disconnected", {
        userId: extWs.userId,
        reason: reason.toString(),
      });
    });

    ws.on("error", (error) => {
      logger.error("[WS] Connection error", {
        userId: extWs.userId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  });
};
