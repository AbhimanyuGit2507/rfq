import { HomePage } from './HomePage';
import { PricingPage } from './PricingPage';
import { PrivacyPage } from './PrivacyPage';
import { SecurityPage } from './SecurityPage';

export const PAGES = { home: HomePage, pricing: PricingPage, security: SecurityPage, privacy: PrivacyPage };
export type PageName = keyof typeof PAGES;
