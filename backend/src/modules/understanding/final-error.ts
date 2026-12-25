import { UnrecoverableError } from 'bullmq';

/** Trying again would change nothing. The message is shown to the rep. */
export class FinalError extends UnrecoverableError {}

/** The plan of the workspace has ended. The request is kept, and read when the plan runs again. */
export class PlanEndedError extends FinalError {
  constructor() {
    super('Your plan has ended. This request is kept and will be read when the plan runs again.');
  }
}
