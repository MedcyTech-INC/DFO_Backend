import {
    CanActivate,
    ExecutionContext,
    ForbiddenException,
    Injectable,
    Logger,
    ServiceUnavailableException,
    UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as jwt from 'jsonwebtoken';
import { V2SupabaseService } from './v2-supabase.service';

export interface V2UserContext {
    id: string;
    email: string;
    name?: string;
    role: string;
    clinic_id: string | null;
    organization_id: string | null;
    is_org_admin: boolean;
    is_clinic_admin: boolean;
}

@Injectable()
export class V2AuthGuard implements CanActivate {
    private readonly logger = new Logger(V2AuthGuard.name);
    private readonly jwtSecret: string;

    constructor(
        private readonly configService: ConfigService,
        private readonly supabaseService: V2SupabaseService,
    ) {
        this.jwtSecret = this.configService.get<string>('JWT_SECRET') as string;
        if (!this.jwtSecret) {
            throw new Error('JWT_SECRET must be defined in environment configuration');
        }
    }

    async canActivate(context: ExecutionContext): Promise<boolean> {
        const request = context.switchToHttp().getRequest();
        const authHeader = request.headers['authorization'];
        if (!authHeader) {
            throw new UnauthorizedException('Missing Authorization header');
        }

        const token = String(authHeader).replace(/^Bearer\s+/i, '').trim();

        let decoded: any;
        try {
            decoded = jwt.verify(token, this.jwtSecret);
        } catch (err: any) {
            throw new UnauthorizedException(err?.message || 'Invalid or expired token');
        }

        if (decoded?.is_super_admin) {
            throw new ForbiddenException('Access Denied: Super Admins cannot access clinic v2 routes.');
        }

        const supabase = this.supabaseService.getClient();
        const { data: userRecord, error } = await supabase
            .from('opdesk_sakhi_clinic_users')
            .select('id, is_active, clinic_id, organization_id, is_org_admin, is_clinic_admin, role')
            .eq('id', decoded.sub)
            .single();

        if (error) {
            this.logger.error(`V2AuthGuard DB check failed for ${decoded.sub}: ${error.message}`);
            if (error.message?.includes('fetch failed') || error.code === 'UND_ERR_CONNECT_TIMEOUT') {
                throw new ServiceUnavailableException('Database connection timeout.');
            }
            throw new UnauthorizedException('Error verifying user account status');
        }

        if (!userRecord || userRecord.is_active === false) {
            throw new UnauthorizedException('User account is disabled or deleted');
        }

        const requestedClinicId = request.headers['x-clinic-id'] ? String(request.headers['x-clinic-id']).trim() : '';
        const effectiveClinicId =
            userRecord.is_org_admin && requestedClinicId
                ? requestedClinicId
                : (decoded.clinic_id || userRecord.clinic_id || null);

        const v2User: V2UserContext = {
            id: decoded.sub,
            email: decoded.email || '',
            name: decoded.name || '',
            role: decoded.user_role || userRecord.role || decoded.role || '',
            clinic_id: effectiveClinicId,
            organization_id: decoded.organization_id || userRecord.organization_id || null,
            is_org_admin: !!(decoded.is_org_admin || userRecord.is_org_admin),
            is_clinic_admin: !!(decoded.is_clinic_admin || userRecord.is_clinic_admin),
        };

        request.v2User = v2User;
        request.user = v2User;
        return true;
    }
}
