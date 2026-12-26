const KEY = 'cd.returnTo';
let leaving = false;

/** Where somebody wanted to go before they had to sign in. Kept in this tab, so it survives a trip to Google or Microsoft. */
export function rememberPlace(path: string): void {
  // Whoever signs out is done. The next person at this computer starts from the beginning.
  if (leaving || path === '/' || path.startsWith('/today')) return;
  sessionStorage.setItem(KEY, path);
}

export const placeToReturn = (): string => sessionStorage.getItem(KEY) ?? '/today';

export function signedIn(): void {
  leaving = false;
  sessionStorage.removeItem(KEY);
}

export function signedOut(): void {
  leaving = true;
  sessionStorage.removeItem(KEY);
}
