/** Who runs this website. Set when the site is built, see docs/runbooks/going-live.md. Empty = not shown. */
export const COMPANY = {
  name: (import.meta.env.VITE_COMPANY_NAME as string | undefined) ?? '',
  address: (import.meta.env.VITE_COMPANY_ADDRESS as string | undefined) ?? '',
  email: (import.meta.env.VITE_COMPANY_EMAIL as string | undefined) ?? '',
};
