import { verify, VerificationError } from './verify.mjs';

try {
  await verify(process.env);
  console.log('All Upwatchly monitors passed.');
} catch (error) {
  console.error('::error::' + (error instanceof VerificationError ? error.message : 'Verification failed.'));
  process.exitCode = 1;
}
