import { UnrecoverableError } from 'bullmq';

/** Trying again would change nothing. The message is shown to the rep. */
export class FinalError extends UnrecoverableError {}

/** Requests that are kept, and read by themselves later. */
export const HELD = ['plan.ended', 'limit.reached'] as const;

/** Mail a stranger sent too much of. A person decides whether to read it, one by one. */
export const HELD_BACK = 'sender.limit';
/** A request that a person closed without a quote. */
export const SET_ASIDE = 'set_aside';

/** The day's limit for the AI is used up. The request is kept, and read when there is room again. */
export class LimitReachedError extends FinalError {
  constructor() {
    super('Today’s limit for reading requests is used up. This one is kept and will be read within a day.');
  }
}

/** The plan of the workspace has ended. The request is kept, and read when the plan runs again. */
export class PlanEndedError extends FinalError {
  constructor() {
    super('Your plan has ended. This request is kept and will be read when the plan runs again.');
  }
}
