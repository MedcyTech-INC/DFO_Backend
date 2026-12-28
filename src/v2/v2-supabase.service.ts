import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createClient, SupabaseClient } from '@supabase/supabase-js';

@Injectable()
export class V2SupabaseService {
    private readonly logger = new Logger(V2SupabaseService.name);
    private readonly client: SupabaseClient;

    constructor(private readonly configService: ConfigService) {
        const url =
            this.configService.get<string>('ORG_SUPABASE_URL') ??
            this.configService.get<string>('app.orgSupabase.url') ??
            this.configService.get<string>('SUPABASE_URL') ??
            this.configService.get<string>('app.supabase.url');

        const key =
            this.configService.get<string>('ORG_SUPABASE_SERVICE_ROLE_KEY') ??
            this.configService.get<string>('ORG_SUPABASE_KEY') ??
            this.configService.get<string>('app.orgSupabase.key') ??
            this.configService.get<string>('SUPABASE_SERVICE_ROLE_KEY') ??
            this.configService.get<string>('SUPABASE_KEY') ??
            this.configService.get<string>('app.supabase.key');

        if (!url || !key) {
            this.logger.error('Supabase credentials missing for V2SupabaseService');
            throw new Error('Supabase credentials are missing');
        }

        this.client = createClient(url, key, {
            auth: {
                autoRefreshToken: false,
                persistSession: false,
            },
        });
    }

    getClient(): SupabaseClient {
        return this.client;
    }
}
