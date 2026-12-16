import { CanActivate, ExecutionContext, Injectable, UnauthorizedException, ForbiddenException, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as jwt from 'jsonwebtoken';
import { ClinicsSupabaseService } from '../services/clinics-supabase.service';

@Injectable()
export class ClinicsAuthGuard implements CanActivate {
    private readonly logger = new Logger(ClinicsAuthGuard.name);
    private readonly jwtSecret: string;

    constructor(
        private readonly configService: ConfigService,
        private readonly supabaseService: ClinicsSupabaseService,
    ) {
        this.jwtSecret = this.configService.get<string>('JWT_SECRET') as string;
        if (!this.jwtSecret) throw new Error('JWT_SECRET must be defined in environment configuration');
    }

    async canActivate(context: ExecutionContext): Promise<boolean> {
        const request = context.switchToHttp().getRequest();
        const authHeader = request.headers['authorization'];

        if (!authHeader) {
            throw new UnauthorizedException('Missing Authorization header');
        }

        const token = authHeader.replace('Bearer ', '');

        try {
            const decoded = jwt.verify(token, this.jwtSecret) as any;
            if (decoded.is_super_admin) {
                throw new ForbiddenException('Access Denied: Super Admins cannot access clinic or patient routes.');
            } else {
                // Query DB to verify the user is still active (blocks Zombie Tokens)
                const supabase = this.supabaseService.getClient();
                const { data: userRecord, error } = await supabase
                    .from('opdesk_sakhi_clinic_users')
                    .select('is_active')
                    .eq('id', decoded.sub)
                    .single();

                if (error) {
                    this.logger.error(`Failed to verify user token status in Supabase for ID: ${decoded.sub}. Error: ${JSON.stringify(error)}`);
                    if (error.message?.includes('fetch failed') || error.code === 'UND_ERR_CONNECT_TIMEOUT') {
                        throw new ServiceUnavailableException('Database connection timeout. Please try again later.'); 
                    }
                    throw new UnauthorizedException('Error verifying user account status');
                }

                if (!userRecord || userRecord.is_active === false) {
                    this.logger.warn(`Rejected soft-deleted or non-existent user token for ID: ${decoded.sub}`);
                    throw new UnauthorizedException('User account is disabled or deleted');
                }
            }

            // Attach user info to request for downstream use
            // IMPORTANT: spread ...decoded FIRST so explicit assignments below override it.
            // decoded.role = 'authenticated' (Supabase claim) — we must NOT let it overwrite user_role.
            request.user = {
                ...decoded,
                id: decoded.sub,
                email: decoded.email,
                role: decoded.user_role || decoded.role,
                name: decoded.name,
            };
            return true;
        } catch (err: any) {
            if (err instanceof UnauthorizedException || err instanceof ForbiddenException) {
                throw err;
            }
            this.logger.warn('JWT validation failed');
            throw new UnauthorizedException('Invalid or expired token');
        }
    }
}
