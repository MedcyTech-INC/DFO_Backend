import { WebSocketGateway, WebSocketServer, SubscribeMessage, OnGatewayConnection, OnGatewayDisconnect, MessageBody, ConnectedSocket } from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { Logger, Injectable } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { ConfigService } from '@nestjs/config';
import * as jwt from 'jsonwebtoken';

@WebSocketGateway({
    cors: {
        origin: process.env.NODE_ENV === 'production'
            ? (process.env.CORS_ORIGINS ? process.env.CORS_ORIGINS.split(',') : false)
            : '*',
        credentials: true,
    },
    namespace: '/qms'
})
@Injectable()
export class QmsGateway implements OnGatewayConnection, OnGatewayDisconnect {
    @WebSocketServer() server: Server;
    private logger: Logger = new Logger('QmsGateway');
    private readonly jwtSecret: string;

    constructor(private readonly configService: ConfigService) {
        this.jwtSecret = this.configService.get<string>('JWT_SECRET') || '';
    }

    private extractDecodedUser(client: Socket): any | null {
        const authToken = client.handshake?.auth?.token;
        const headerAuth = client.handshake?.headers?.authorization;
        const raw = typeof authToken === 'string' ? authToken : (typeof headerAuth === 'string' ? headerAuth : '');
        const token = raw.startsWith('Bearer ') ? raw.slice(7) : raw;
        if (!token || !this.jwtSecret) return null;
        try {
            return jwt.verify(token, this.jwtSecret) as any;
        } catch {
            return null;
        }
    }

    handleConnection(client: Socket, ...args: any[]) {
        const user = this.extractDecodedUser(client);
        if (!user || user.is_super_admin) {
            this.logger.warn(`Unauthorized QMS socket rejected: ${client.id}`);
            client.disconnect(true);
            return;
        }
        client.data.user = user;
        this.logger.log(`Client connected: ${client.id} (clinic=${user.clinic_id})`);
    }

    handleDisconnect(client: Socket) {
        this.logger.log(`Client disconnected: ${client.id}`);
    }

    @SubscribeMessage('join_queue_room')
    handleJoinRoom(@MessageBody() data: { tenantId: string, doctorId: string }, @ConnectedSocket() client: Socket) {
        const user = client.data?.user || this.extractDecodedUser(client);
        if (!user || !user.clinic_id) {
            return { event: 'error', message: 'Unauthorized' };
        }
        // Enforce tenant isolation: socket can only join its own active clinic_id room
        const verifiedTenantId = user.clinic_id;
        if (data?.tenantId && data.tenantId !== verifiedTenantId) {
            this.logger.warn(`Cross-tenant QMS room join blocked: client=${client.id} requested=${data.tenantId} actual=${verifiedTenantId}`);
            return { event: 'error', message: 'Forbidden: cross-tenant room access denied' };
        }
        const roomName = `tenant_${verifiedTenantId}_doctor_${data.doctorId}`;
        client.join(roomName);
        this.logger.log(`Client ${client.id} joined room: ${roomName}`);
        return { event: 'joined', room: roomName };
    }

    @SubscribeMessage('leave_queue_room')
    handleLeaveRoom(@MessageBody() data: { tenantId: string, doctorId: string }, @ConnectedSocket() client: Socket) {
        const roomName = `tenant_${data.tenantId}_doctor_${data.doctorId}`;
        client.leave(roomName);
        this.logger.log(`Client ${client.id} left room: ${roomName}`);
        return { event: 'left', room: roomName };
    }

    // Subscribe to internal NestJS EventEmitter events from QmsEngineService
    @OnEvent('queue.updated')
    handleQueueUpdatedEvent(payload: { tenantId: string, doctorId: string, appointmentId: string, status: string, token: string }) {
        const roomName = `tenant_${payload.tenantId}_doctor_${payload.doctorId}`;
        this.logger.log(`Broadcasting queue.updated to ${roomName}`);
        
        // Broadcast to all clients in this specific hospital/doctor room
        this.server.to(roomName).emit('queue_updated', payload);
    }
}
