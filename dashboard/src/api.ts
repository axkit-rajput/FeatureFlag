export const API_BASE = import.meta.env.VITE_API_BASE ?? 'http://localhost:3000';
const API_KEY = import.meta.env.VITE_API_KEY;

export function apiFetch(path: string, options: RequestInit = {}): Promise<Response> {
  return fetch(`${API_BASE}${path}`, {
    ...options,
    headers: {
      ...options.headers,
      'x-api-key': API_KEY,
    },
  });
}

/**
 * Pulls the server's own message off a failed response.
 *
 * Without this the UI reported every failure as "Request failed: 500" and threw
 * the useful part away — the API sends `{ error }` for handled failures and
 * `{ message }` for Fastify validation errors.
 */
export async function readErrorMessage(response: Response, fallback: string): Promise<string> {
  try {
    const body = await response.json();

    if (body && typeof body.error === 'string' && body.error.length > 0) {
      return body.error;
    }

    if (body && typeof body.message === 'string' && body.message.length > 0) {
      return body.message;
    }
  } catch {
    // No JSON body to read — fall through to the generic message.
  }

  return `${fallback} (HTTP ${response.status})`;
}
