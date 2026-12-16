/**
 * Runs the Leave Policy 2027 job once, from the command line:
 *
 *   node dist/cli/leave-policy.js           shows what it would change, and changes nothing
 *   node dist/cli/leave-policy.js --apply   changes it
 *
 * Production doesn't need this: the job runs there every night. Dev has no nightly jobs, so its
 * deploy script runs this.
 */
import { NestFactory } from '@nestjs/core';

import { AppModule } from '../app.module';
import { LeavePolicyService } from '../modules/leave-allocation/leave-policy.service';

async function main() {
  // This is one job, not the server: it must not start the nightly jobs or send anything.
  process.env.CRON_ENABLED = 'false';
  process.env.OUTBOUND_ENABLED = 'false';

  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error'] });
  try {
    const report = await app
      .get(LeavePolicyService, { strict: false })
      .run({ dryRun: !process.argv.includes('--apply') });
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await app.close();
  }
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  },
);
