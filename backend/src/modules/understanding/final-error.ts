import { UnrecoverableError } from 'bullmq';

/** Trying again would change nothing. The message is shown to the rep. */
export class FinalError extends UnrecoverableError {}
