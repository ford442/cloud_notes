// src/services/baseUrl.ts
// The VPS base URL, shared by every client of storage.noahcohn.com.

const DEFAULT_BASE_URL = 'https://storage.noahcohn.com';

/** Base URL of the VPS storage manager; overridable via localStorage `api_url`. */
export function getVpsBaseUrl(): string {
  if (typeof localStorage !== 'undefined') {
    const saved = localStorage.getItem('api_url');
    if (saved) return saved.replace(/\/$/, '');
  }
  return DEFAULT_BASE_URL;
}
