import 'dotenv/config';
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { preflight } from './common/preflight';
import { PrismaService } from './prisma/prisma.service';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  app.disable('x-powered-by');
  // Behind exactly one proxy (Caddy). Without it every client would share the proxy's address.
  if (process.env.TRUST_PROXY === '1') app.set('trust proxy', 1);
  app.enableShutdownHooks();
  await preflight(app.get(PrismaService));
  await app.listen(process.env.PORT ?? 3001);
}
void bootstrap().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
