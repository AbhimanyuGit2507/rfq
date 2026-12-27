import { OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import {
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Emitter } from '@socket.io/redis-emitter';
import { SocketEventName, SocketEventPayload } from '@cd/contracts';
import type { Server, Socket } from 'socket.io';
import { logJson } from '../../common/logger.js';
import { webOrigins } from '../../common/web-origins.js';
import { AuthService } from '../auth/auth.service.js';
import { RedisService } from '../redis/redis.service.js';

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const value = part.slice(idx + 1).trim();
      try {
        out[part.slice(0, idx).trim()] = decodeURIComponent(value);
      } catch {
        // Another program's cookie, or a broken one. It is not our session either way.
      }
    }
  }
  return out;
}

const CHECK_MS = 60_000;

@WebSocketGateway({
  namespace: '/events',
  cors: { origin: true, credentials: true },
})
export class EventsGateway implements OnGatewayConnection, OnGatewayDisconnect, OnModuleInit, OnModuleDestroy {
  @WebSocketServer()
  server?: Server;

  private readonly emitter: Emitter;
  /** Who is connected to this process, with the sign-in they came in with. */
  private readonly connected = new Map<Socket, string>();
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly auth: AuthService,
    redis: RedisService,
  ) {
    // Enables worker-only processes (MODE=worker) to publish events across Redis to API replicas (§6.2)
    this.emitter = new Emitter(redis.getClient());
  }

  onModuleInit(): void {
    this.timer = setInterval(() => void this.checkConnections(), CHECK_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  handleDisconnect(client: Socket): void {
    this.connected.delete(client);
  }

  /** A connection stays open for as long as the tab does. Whoever was signed out or blocked since loses it here. */
  async checkConnections(): Promise<void> {
    for (const [client, token] of [...this.connected]) {
      try {
        const session = await this.auth.validateSession(token, true);
        if (session && !session.mustAddTwoStep) continue;
        this.connected.delete(client);
        client.disconnect(true);
      } catch (err) {
        // The database is away. The connection is looked at again in a minute.
        logJson('warn', 'A live connection could not be checked', { err: err instanceof Error ? err.message : String(err) });
        return;
      }
    }
  }

  /** Never throws: nothing awaits it, so an error here would stop the whole process. */
  async handleConnection(client: Socket): Promise<void> {
    try {
      await this.connect(client);
    } catch (err) {
      logJson('warn', 'A live connection could not be set up', { err: err instanceof Error ? err.message : String(err) });
      client.disconnect(true);
    }
  }

  private async connect(client: Socket): Promise<void> {
    const { origin } = client.handshake.headers;
    if (origin && !webOrigins().includes(origin)) {
      client.disconnect(true);
      return;
    }
    const cookies = parseCookies(client.handshake.headers.cookie);
    const token = cookies['cd_session'] ?? '';
    const session = await this.auth.validateSession(token);
    if (!session || session.mustAddTwoStep) {
      client.disconnect(true);
      return;
    }
    client.data.tenantId = session.tenantId;
    client.data.userId = session.userId;
    client.data.userName = session.name;
    await client.join(`tenant:${session.tenantId}`);
    await client.join(`user:${session.userId}`);
    this.connected.set(client, token);
  }

  @SubscribeMessage('quote.viewing')
  handleQuoteViewing(client: Socket, payload: { quoteId: string }): void {
    const tenantId = client.data.tenantId as string | undefined;
    if (!tenantId || !payload?.quoteId) return;
    this.emitToTenant(tenantId, 'quote.viewing', {
      id: payload.quoteId,
      userId: client.data.userId as string,
      meta: { userName: client.data.userName },
    });
  }

  emitToTenant(tenantId: string, event: SocketEventName, payload: SocketEventPayload): void {
    if (this.server) {
      this.server.to(`tenant:${tenantId}`).emit(event, payload);
    } else {
      this.emitter.of('/events').to(`tenant:${tenantId}`).emit(event, payload);
    }
  }

  emitToUser(userId: string, event: SocketEventName, payload: SocketEventPayload): void {
    if (this.server) {
      this.server.to(`user:${userId}`).emit(event, payload);
    } else {
      this.emitter.of('/events').to(`user:${userId}`).emit(event, payload);
    }
  }
}
