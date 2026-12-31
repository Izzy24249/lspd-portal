// GET /api/photo/<id>: a photo uploaded to a record. The id is long and random, like an Imgur link.
export async function onRequestGet({ env, params }) {
  const id = String(params.id || ''), none = () => new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } }); if (!/^[0-9a-f-]{36}$/.test(id)) return none();
  const r = await env.CID_DB.prepare('SELECT data FROM photo_data WHERE id = ?').bind(id).first().catch(() => null); if (!r) return none();
  return new Response(Uint8Array.from(atob(r.data), (c) => c.charCodeAt(0)), { headers: { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=86400', 'x-content-type-options': 'nosniff', 'x-robots-tag': 'noindex' } });
}
