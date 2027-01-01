// Credentials may only be sent over HTTPS, or to a local development server.
function endpoint(value: string): string {
  if (!value) return '';
  try {
    const url = new URL(value);
    if (url.username || url.password || url.hash || url.search) return '';
    if (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) return url.href;
  } catch { /* Invalid configuration leaves sync disabled. */ }
  return '';
}
export const SYNC_ENDPOINT = endpoint(import.meta.env.VITE_SYNC_URL || '');
