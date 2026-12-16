import { INestApplication, Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';

import { AppModule } from './app.module';
import { cronEnabled, outboundEnabled } from './common/utils/runtime-switches.util';

declare const module: any;

type GlobalState = {
  __nestApp__?: INestApplication;
  __signalsRegistered__?: boolean;
};

const globalState = globalThis as typeof globalThis & GlobalState;

async function closeExistingApp(signal?: string) {
  const existingApp = globalState.__nestApp__;
  if (!existingApp) {
    return;
  }

  try {
    if (signal) {
    }
    await existingApp.close();
  } catch (error) {
  } finally {
    globalState.__nestApp__ = undefined;
  }
}

function registerSignalHandlers() {
  if (globalState.__signalsRegistered__) {
    return;
  }

  ['SIGINT', 'SIGTERM', 'SIGUSR2'].forEach((signal) => {
    process.on(signal, () => {
      void (async () => {
        await closeExistingApp(signal);
        process.exit(0);
      })();
    });
  });

  globalState.__signalsRegistered__ = true;
}

async function bootstrap() {
  registerSignalHandlers();

  await closeExistingApp();

  const app = await NestFactory.create(AppModule);
  globalState.__nestApp__ = app;

  if (!cronEnabled()) {
    Logger.warn('CRON_ENABLED=false: scheduled jobs will not run.', 'Bootstrap');
  }
  if (!outboundEnabled()) {
    Logger.warn('OUTBOUND_ENABLED=false: no Slack, Discord, email or Google Sheets writes.', 'Bootstrap');
  }

  // --- FIX 1: Enable CORS for your frontend ---
  app.enableCors({
    origin: true, // 'true' allows all origins temporarily. For production, replace with your frontend URL like 'https://yourfrontend.com'
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE',
    credentials: true, 
  });

  app.enableShutdownHooks();
  
  // --- FIX 2: Cleaned up the extra semicolon ---
  app.setGlobalPrefix('api/v1');

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
      transformOptions: {
        enableImplicitConversion: true,
      },
    }),
  );

  // --- FIX 3: Fixed Swagger Servers to prevent /api/api duplication ---
  const swaggerConfig = new DocumentBuilder()
    .setTitle('Activity Tracker API')
    .setDescription('Employee activity tracking service')
    .setVersion('1.0.0')
    .addServer('/', 'Default Server') // Since global prefix has 'api/v1', we just use '/'
    .addBearerAuth({
      type: 'http',
      scheme: 'bearer',
      bearerFormat: 'JWT',
    })
    .build();

  const swaggerDocument = SwaggerModule.createDocument(app, swaggerConfig, {
    operationIdFactory: (controllerKey: string, methodKey: string) => methodKey,
  });
  
  // Apply global security to all endpoints by default
  swaggerDocument.security = [{ bearer: [] }];
  
  SwaggerModule.setup('docs', app, swaggerDocument);

  await app.listen(3000, '0.0.0.0');

  if (module?.hot) {
    module.hot.accept();
    module.hot.dispose(() => app.close());
  }
}

if (require.main === module) {
  bootstrap().catch((error) => {
    Logger.error(`Startup failed: ${error instanceof Error ? error.stack : error}`, 'Bootstrap');
    process.exit(1);
  });
}

export { bootstrap };