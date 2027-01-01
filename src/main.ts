import { INestApplication, RequestMethod, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';

import { AppModule } from './app.module';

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

  // Slack signs the exact bytes it sends, so its requests are checked against the raw body.
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    rawBody: true,
  });
  // Slack sends the whole form back with each answer, and a long project list passes the usual 100 kB.
  app.useBodyParser('urlencoded', { extended: true, limit: '1mb' });
  globalState.__nestApp__ = app;

  // --- FIX 1: Enable CORS for your frontend ---
  app.enableCors({
    origin: true, // 'true' allows all origins temporarily. For production, replace with your frontend URL like 'https://yourfrontend.com'
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE',
    credentials: true, 
  });

  app.enableShutdownHooks();
  
  // --- FIX 2: Cleaned up the extra semicolon ---
  app.setGlobalPrefix('api/v1', {
    // Claude looks for its sign-in details at fixed addresses at the root of the site.
    exclude: [{ path: '.well-known/(.*)', method: RequestMethod.GET }],
  });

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
    process.exit(1);
  });
}

export { bootstrap };