import { HomePage } from './HomePage';
import { PrivacyPage } from './PrivacyPage';
import { SecurityPage } from './SecurityPage';

export const PAGES = { home: HomePage, security: SecurityPage, privacy: PrivacyPage };
export type PageName = keyof typeof PAGES;
