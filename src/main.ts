import 'reflect-metadata';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';
import type { NextFunction, Request, Response } from 'express';
import { AppModule } from './app.module';
import { setupApp } from './setup';

const SERVER_PREFIXES = ['/api', '/saml/', '/scim/'];

async function main() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  const cfg = app.get<TunakoConfig>(TUNAKO_CONFIG);
  const log = new Logger('tunako-id');
  setupApp(app);

  const webDir = cfg.webDir;
  if (webDir && existsSync(join(webDir, 'index.html'))) {
    app.useStaticAssets(webDir, { index: false });
    app.use((req: Request, res: Response, next: NextFunction) => {
      const server = req.path === '/config.json' || SERVER_PREFIXES.some((p) => req.path.startsWith(p));
      if (req.method === 'GET' && !server) res.sendFile(join(webDir, 'index.html'));
      else next();
    });
    log.log(`serving SPA from ${webDir}`);
  }
  app.enableShutdownHooks();
  await app.listen(cfg.port, cfg.host);
  log.log(`id listening on http://${cfg.host}:${cfg.port} (issuer ${cfg.oidcIssuer})`);
}

void main();
