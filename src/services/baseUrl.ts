// src/services/baseUrl.ts
// The VPS base URL, shared by every client of the storage manager. Read it only
// through `getVpsBaseUrl()`.

/** `VITE_API_URL` replaces the default at build time. */
const DEFAULT_BASE_URL = (import.meta.env.VITE_API_URL || 'https://storage.noahcohn.com').replace(/\/$/, '');

/** Base URL of the VPS storage manager; overridable via localStorage `api_url`. */
export function getVpsBaseUrl(): string {
  if (typeof localStorage !== 'undefined') {
    const saved = localStorage.getItem('api_url');
    if (saved) return saved.replace(/\/$/, '');
  }
  return DEFAULT_BASE_URL;
}
