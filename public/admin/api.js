/** Calls to the backend. The admin cookie is sent automatically (same origin). */

/** The backend answered with an error, e.g. code 'INVALID_CREDENTIALS'. */
export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function getJson(path, params) {
  const query = new URLSearchParams(
    Object.entries(params).filter(([, value]) => value !== undefined && value !== ''),
  );
  return readAnswer(await fetch(`${path}?${query}`));
}

export async function postJson(path, body = {}) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return readAnswer(response);
}

async function readAnswer(response) {
  if (response.status === 204) return undefined;
  const body = await response.json().catch(() => undefined);
  if (response.ok) return body;
  throw new ApiError(
    response.status,
    body?.error?.code,
    body?.error?.message ?? `The server answered with status ${response.status}`,
  );
}
