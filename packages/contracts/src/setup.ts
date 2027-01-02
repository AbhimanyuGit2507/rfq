/** What a new workspace does first, in the words of the Setup page and of the reminder emails. */
export const SETUP_WORDS = {
  catalog: {
    title: 'Add your items',
    why: 'A price list in a spreadsheet or an export from your ERP is enough. You see how the columns are read before anything is saved.',
    takes: '5 minutes',
  },
  request: {
    title: 'Try a real request',
    why: 'Paste an email a buyer sent you and compare the draft with the quote you made. Nothing goes to the buyer.',
    takes: '2 minutes',
  },
  email: {
    title: 'Get your emails in',
    why: 'From then on requests arrive by themselves, each with its quote drafted. Whoever looks after your email adds one rule.',
    takes: '10 minutes',
  },
  company: { title: 'Your address and logo', why: 'They go on every quote.', takes: '2 minutes' },
  team: { title: 'Your team', why: 'Invite everyone who quotes, and who approves.', takes: '2 minutes' },
  customers: { title: 'Your customers', why: 'Buyers are then recognized by their email and get their own prices.', takes: '5 minutes' },
  margin: { title: 'Approval rules', why: 'Until you choose, a manager is asked below a margin of 22 percent.', takes: '1 minute' },
} as const;

export type SetupStepId = keyof typeof SETUP_WORDS;

/** The three steps that make it work. All others make it better, and wait until there is time. */
export const SETUP_STEPS = ['catalog', 'request', 'email'] as const satisfies readonly SetupStepId[];
export const isSetupStep = (id: string): boolean => (SETUP_STEPS as readonly string[]).includes(id);

/** A company can go on adding its requests by hand. */
export const SKIPPABLE_STEPS = ['email'] as const satisfies readonly SetupStepId[];
