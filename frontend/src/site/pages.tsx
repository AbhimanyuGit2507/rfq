import React from 'react';
import { HomePage } from './HomePage';
import { IndustryPage } from './IndustryPage';
import { PricingPage } from './PricingPage';
import { PrivacyPage } from './PrivacyPage';
import { SecurityPage } from './SecurityPage';
import { electrical, fasteners, pipe } from './trades';

export const PAGES = {
  home: HomePage,
  pricing: PricingPage,
  security: SecurityPage,
  privacy: PrivacyPage,
  fasteners: () => <IndustryPage trade={fasteners} />,
  pipe: () => <IndustryPage trade={pipe} />,
  electrical: () => <IndustryPage trade={electrical} />,
};
export type PageName = keyof typeof PAGES;
