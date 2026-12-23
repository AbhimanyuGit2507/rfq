import { OnModuleDestroy } from '@nestjs/common';
import {
  OnGatewayConnection,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Emitter } from '@socket.io/redis-emitter';
import { SocketEventName, SocketEventPayload } from '@cd/contracts';
import type { Server, Socket } from 'socket.io';
import { AuthService } from '../auth/auth.service.js';
import { RedisService } from '../redis/redis.service.js';

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return out;
}

@WebSocketGateway({
  namespace: '/events',
  cors: { origin: true, credentials: true },
})
export class EventsGateway implements OnGatewayConnection, OnModuleDestroy {
  @WebSocketServer()
  server?: Server;

  private readonly emitter: Emitter;

  constructor(
    private readonly auth: AuthService,
    redis: RedisService,
  ) {
    // Enables worker-only processes (MODE=worker) to publish events across Redis to API replicas (§6.2)
    this.emitter = new Emitter(redis.getClient());
  }

  onModuleDestroy(): void {
    // Emitter reuses RedisService client
  }

  async handleConnection(client: Socket): Promise<void> {
    const cookies = parseCookies(client.handshake.headers.cookie);
    const token = cookies['cd_session'] ?? '';
    const session = await this.auth.validateSession(token);
    if (!session) {
      client.disconnect(true);
      return;
    }
    client.data.tenantId = session.tenantId;
    client.data.userId = session.userId;
    client.data.userName = session.name;
    await client.join(`tenant:${session.tenantId}`);
    await client.join(`user:${session.userId}`);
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
