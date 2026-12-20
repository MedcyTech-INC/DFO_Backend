// Trigger IDE reload
import { Module, Global, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { RedisCacheService } from 'src/infrastructure/cache/redis-cache.service';

@Global()
@Module({
  providers: [
    {
      provide: 'REDIS_CLIENT',
      useFactory: (configService: ConfigService, mockClient?: any) => {
        const logger = new Logger('RedisCacheModule');
        if (process.env.NODE_ENV !== 'production' && mockClient) {
          return mockClient;
        }

        const isProd = process.env.NODE_ENV === 'production';
        const host = configService.get<string>('REDIS_HOST', 'localhost');
        const port = configService.get<number>('REDIS_PORT', 6379);
        const password = configService.get<string>('REDIS_PASSWORD');
        const tlsStr = configService.get<string>('REDIS_TLS');
        const tls = tlsStr === 'true' ? {} : undefined;

        const client = new Redis({
          host,
          port,
          password: password || undefined,
          tls,
          maxRetriesPerRequest: null,
          enableReadyCheck: false,
          ...(isProd ? {} : { lazyConnect: true }),
          retryStrategy(times) {
            if (!isProd) return Math.min(times * 5000, 30000);
            return Math.min(times * 50, 2000);
          },
        });

        let loggedUnavailable = false;
        client.on('error', (err: any) => {
          if (!loggedUnavailable) {
            loggedUnavailable = true;
            logger.warn(`Redis unavailable at ${host}:${port} (${err?.message || err}). Cache disabled until Redis is reachable.`);
          }
        });
        client.on('ready', () => {
          loggedUnavailable = false;
        });

        return client;
      },
      inject: [ConfigService, { token: 'REDIS_MOCK_CLIENT', optional: true }],
    },
    RedisCacheService,
  ],
  exports: ['REDIS_CLIENT', RedisCacheService],
})
export class RedisCacheModule {}
