import assert from 'node:assert/strict';

export async function sessionHeaders(url: string): Promise<Record<string, string>> {
  const res = await fetch(url + '/api/session');
  assert.equal(res.status, 200);
  const { token } = await res.json() as { token: string };
  assert.ok(token);
  return { 'X-Chronos-Session': token };
}
