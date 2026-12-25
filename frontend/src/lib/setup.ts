import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '../api/client';
import { useAuth } from './auth';

interface Step {
  title: string;
  why: string;
  takes: string;
  to: string;
  action: string;
}

const STEPS: Record<string, Step> = {
  company: {
    title: 'Your company details',
    why: 'Your name, address, terms and logo go on every quote.',
    takes: '3 minutes',
    to: '/settings',
    action: 'Add your details',
  },
  catalog: {
    title: 'Your items and prices',
    why: 'An export from your ERP or a price list in a spreadsheet is enough to start. Columns are found by their names, and you check them before anything is saved.',
    takes: '10 minutes',
    to: '/catalog',
    action: 'Add your items',
  },
  request: {
    title: 'Try an email from last week',
    why: 'Paste one a buyer sent you and compare the draft with the quote you made. Nothing goes to the buyer.',
    takes: '2 minutes',
    to: '/inbox?add',
    action: 'Paste an email',
  },
  customers: {
    title: 'Your customers and their reps',
    why: 'A buyer is recognized by their email domain and gets their own prices. With a sales rep in the list, each request goes to the right person at once.',
    takes: '10 minutes',
    to: '/customers',
    action: 'Add your customers',
  },
  margin: {
    title: 'When a manager has to approve',
    why: 'Choose the lowest margin a rep may give, and a total above which every quote gets a second look. Until you choose, the lowest margin is 22 percent.',
    takes: '1 minute',
    to: '/settings',
    action: 'Set the rules',
  },
  team: {
    title: 'Your team',
    why: 'Invite everyone who quotes, and at least one person who can approve. Each of them chooses a password and connects their own mailbox.',
    takes: '2 minutes',
    to: '/team',
    action: 'Invite people',
  },
  email: {
    title: 'Send buyer emails here',
    why: 'From then on requests arrive by themselves, each with a quote already drafted. This is marked done when the first email has come in.',
    takes: '10 minutes, by whoever looks after your email',
    to: '/settings',
    action: 'Use another address',
  },
  quote: {
    title: 'Send your first quote',
    why: 'Check the lines marked for you, then send. The buyer can accept on the page they get.',
    takes: '2 minutes',
    to: '/inbox',
    action: 'Open the requests',
  },
};

/** What is left to set up. Only admins are asked. */
export function useSetup() {
  const admin = useAuth().can('admin:users');
  const { data } = useQuery({
    queryKey: ['setup'],
    queryFn: () => apiFetch<{ steps: Array<{ id: string; done: boolean }> }>('/v1/settings/setup'),
    enabled: admin,
  });
  return { steps: (data?.steps ?? []).flatMap((s) => (STEPS[s.id] ? [{ ...s, ...STEPS[s.id]! }] : [])) };
}
