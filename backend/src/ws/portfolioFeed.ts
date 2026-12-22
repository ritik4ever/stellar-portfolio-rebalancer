import { WebSocketServer, WebSocket } from 'ws';
import { verifyAccessTokenForWebSocket } from '../middleware/requireJwt.js';
import { logger } from '../utils/logger.js';
import { ReflectorService } from '../services/reflector.js';
import { portfolioStorage } from '../services/portfolioStorage.js';
import { tokenRevocationService } from '../services/tokenRevocation.js';

interface PortfolioWebSocket extends WebSocket {
    isAlive: boolean;
    userId?: string;
    portfolioId?: string;
    accessToken?: string;
    tokenIssuedAt?: number;
    lastActivityTime: number;
}

const PRICE_BROADCAST_INTERVAL_MS = 30_000;
const INACTIVITY_TIMEOUT_MS = 90_000;
const HEARTBEAT_INTERVAL_MS = 30_000;

function extractTokenFromRequest(req: any): string | null {
    const authHeader = req.headers.authorization;
    if (authHeader?.startsWith('Bearer ')) {
        return authHeader.slice(7);
    }
    const url = new URL(req.url || '', `ws://${req.headers.host || 'localhost'}`);
    return url.searchParams.get('token');
}

export const initPortfolioFeedWebSocket = (wss: WebSocketServer) => {
    const reflectorService = new ReflectorService();

    // Heartbeat & Stale Connection Cleanup
    const interval = setInterval(() => {
        void (async () => {
            const now = Date.now();
            await Promise.all(Array.from(wss.clients).map(async (ws) => {
                const client = ws as PortfolioWebSocket;

                if (now - client.lastActivityTime > INACTIVITY_TIMEOUT_MS) {
                    logger.info('[WS Portfolio] Terminating stale connection', { portfolioId: client.portfolioId, userId: client.userId });
                    return ws.terminate();
                }

                if (client.userId && client.accessToken) {
                    try {
                        const revoked = await tokenRevocationService.isAccessTokenRevoked(client.accessToken, client.userId, client.tokenIssuedAt);
                        if (revoked) {
                            logger.info('[WS Portfolio] Terminating connection — token revoked', {
                                userId: client.userId,
                                portfolioId: client.portfolioId
                            });
                            ws.close(1008, 'Token revoked');
                            return;
                        }
                    } catch (error) {
                        logger.warn('[WS Portfolio] Revocation check failed during heartbeat', {
                            userId: client.userId,
                            portfolioId: client.portfolioId,
                            error: error instanceof Error ? error.message : String(error)
                        });
                    }
                }

                if (client.isAlive === false) {
                    logger.info('[WS Portfolio] Terminating unresponsive connection', { portfolioId: client.portfolioId, userId: client.userId });
                    return ws.terminate();
                }

                client.isAlive = false;
                ws.ping();

                if (ws.readyState === WebSocket.OPEN) {
                    ws.send(JSON.stringify({ type: 'HEARTBEAT', timestamp: Date.now() }));
                }
            }));
        })();
    }, HEARTBEAT_INTERVAL_MS);

    // Broadcast Portfolio Value
    const broadcastInterval = setInterval(async () => {
        if (wss.clients.size === 0) return;
        
        try {
            const { prices } = await reflectorService.getCurrentPricesWithMeta();
            
            wss.clients.forEach((ws) => {
                const client = ws as PortfolioWebSocket;
                if (ws.readyState !== WebSocket.OPEN || !client.portfolioId) return;

               
                const message = JSON.stringify({
                    type: 'PORTFOLIO_VALUE_UPDATE',
                    portfolioId: client.portfolioId,
                    timestamp: Date.now(),
                    prices: prices // Sending the price tick as requested "price-tick-updated portfolio value"
                });
                
                ws.send(message);
            });
        } catch (err) {
            logger.warn('[WS Portfolio] Broadcast failed', { error: String(err) });
        }
    }, PRICE_BROADCAST_INTERVAL_MS);

    wss.on('close', () => {
        clearInterval(interval);
        clearInterval(broadcastInterval);
    });

    wss.on('connection', async (ws: WebSocket, req: any) => {
        const client = ws as PortfolioWebSocket;
        client.isAlive = true;
        client.lastActivityTime = Date.now();

        // Extract portfolioId from URL /ws/portfolio/:id
        const pathname = new URL(req.url || '', `ws://${req.headers.host || 'localhost'}`).pathname;
        const match = pathname.match(/\/ws\/portfolio\/([^\/]+)/);
        if (match) {
            client.portfolioId = match[1];
        } else {
            ws.close(1008, 'Portfolio ID missing in URL');
            return;
        }

        const token = extractTokenFromRequest(req);
        if (!token) {
            ws.close(1008, 'Authentication token missing');
            return;
        }

        const verification = verifyAccessTokenForWebSocket(token);
        if (!verification.ok) {
            ws.close(1008, `Authentication failed: ${verification.message}`);
            return;
        }

        const revoked = await tokenRevocationService.isAccessTokenRevoked(token, verification.payload.sub);
        if (revoked) {
            ws.close(1008, 'Token revoked');
            return;
        }

        client.userId = verification.payload.sub;
        client.accessToken = token;
        client.tokenIssuedAt = typeof verification.payload.iat === 'number' ? verification.payload.iat : undefined;

        // Verify portfolio ownership
        try {
            const portfolio = await portfolioStorage.getPortfolio(client.portfolioId);
            if (!portfolio) {
                logger.warn('[WS Portfolio] Portfolio not found', { userId: client.userId, portfolioId: client.portfolioId });
                ws.close(1008, 'Portfolio not found');
                return;
            }

            const ownerAddress = (portfolio as any).userAddress || (portfolio as any).userId;
            if (ownerAddress && ownerAddress !== client.userId) {
                logger.warn('[WS Portfolio] Ownership verification failed — user does not own portfolio', {
                    userId: client.userId,
                    portfolioId: client.portfolioId,
                    ownerAddress
                });
                ws.close(1008, 'Unauthorized portfolio feed access');
                return;
            }
        } catch (err) {
            logger.error('[WS Portfolio] Portfolio ownership check failed', { error: String(err) });
            ws.close(1008, 'Portfolio lookup error');
            return;
        }

        logger.info('[WS Portfolio] Client authenticated and connected', { userId: client.userId, portfolioId: client.portfolioId });

        ws.send(JSON.stringify({
            type: 'CONNECTION_ACK',
            message: 'Connected to portfolio feed',
            portfolioId: client.portfolioId
        }));

        ws.on('pong', () => {
            client.isAlive = true;
            client.lastActivityTime = Date.now();
        });

        ws.on('message', async (message) => {
            client.isAlive = true;
            client.lastActivityTime = Date.now();

            if (client.userId && client.accessToken) {
                try {
                    const revoked = await tokenRevocationService.isAccessTokenRevoked(client.accessToken, client.userId, client.tokenIssuedAt);
                    if (revoked) {
                        ws.close(1008, 'Token revoked');
                        return;
                    }
                } catch (error) {
                    logger.warn('[WS Portfolio] Revocation check failed on message', {
                        userId: client.userId,
                        portfolioId: client.portfolioId,
                        error: error instanceof Error ? error.message : String(error)
                    });
                }
            }

            try {
                const data = JSON.parse(message.toString());
                if (data.type === 'PING') {
                    ws.send(JSON.stringify({ type: 'PONG', timestamp: Date.now() }));
                }
            } catch (e) {
                // Ignore invalid JSON
            }
        });

        ws.on('close', () => {
            logger.info('[WS Portfolio] Client disconnected', { userId: client.userId, portfolioId: client.portfolioId });
        });
    });
};
