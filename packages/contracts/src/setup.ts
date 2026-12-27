/** The steps of a new workspace, in the words of the Setup page and of the reminder emails. */
export const SETUP_WORDS = {
  company: { title: 'Company details', why: 'Your name, address, terms and logo go on every quote.', takes: '3 minutes' },
  catalog: {
    title: 'Items and prices',
    why: 'An export from your ERP or a price list in a spreadsheet is enough to start. Columns are found by their names, and you check them before anything is saved.',
    takes: '10 minutes',
  },
  request: {
    title: 'Test with a past request',
    why: 'Paste one a buyer sent you and compare the draft with the quote you made. Nothing goes to the buyer.',
    takes: '2 minutes',
  },
  customers: {
    title: 'Customers and sales reps',
    why: 'A buyer is recognized by their email domain and gets their own prices. With a sales rep in the list, each request goes to the right person at once.',
    takes: '10 minutes',
  },
  margin: {
    title: 'Approval rules',
    why: 'Choose the lowest margin a rep may give, and a total above which every quote gets a second look. Until you choose, the lowest margin is 22 percent.',
    takes: '1 minute',
  },
  team: {
    title: 'Your team',
    why: 'Invite everyone who quotes, and at least one person who can approve. Each of them chooses a password and connects their own mailbox.',
    takes: '2 minutes',
  },
  email: {
    title: 'Email intake',
    why: 'From then on requests arrive by themselves, each with a quote already drafted. This is marked done when the first email has come in.',
    takes: '10 minutes, by your email administrator',
  },
  quote: { title: 'Send your first quote', why: 'Check the lines marked for you, then send. The buyer can accept on the page they get.', takes: '2 minutes' },
} as const;

export type SetupStepId = keyof typeof SETUP_WORDS;

/** Steps a company can do without, such as a team when one person quotes. */
export const OPTIONAL_STEPS = ['customers', 'margin', 'team', 'email'] as const satisfies readonly SetupStepId[];
export const isOptionalStep = (id: string): boolean => (OPTIONAL_STEPS as readonly string[]).includes(id);
