// /api/discord/<path>  ->  https://discord.com/api/v10/<path>
// Discord wants bots to identify themselves (User-Agent "DiscordBot (...)"), and Google Apps Script can't set that, so its bot
// calls are refused with 403 "internal network error". The backend sends them here and this passes them on, properly labelled.
// Nothing is stored or logged. The bot token stays in Apps Script and arrives with each call; without a valid one Discord says no.
// Only the calls the MDT makes are passed on, and only for the LSPD server. The one thing that can be removed is a role
// from a member (the MDT's 14-day temp roles ending); nothing else can be deleted through here.
const GUILD = '1176588747991699536', ID = '\\d{15,21}';
const ALLOW = [
  ['GET', '/users/@me'], ['POST', '/users/@me/channels'], ['GET', '/oauth2/applications/@me'],
  ['GET', `/applications/${ID}/commands`], ['GET', `/applications/${ID}/guilds/${GUILD}/commands`],
  ['GET PATCH', `/channels/${ID}`], ['GET POST', `/channels/${ID}/messages`], ['GET PATCH', `/channels/${ID}/messages/${ID}`],
  ['GET', `/guilds/${GUILD}/messages/search`], ['GET PATCH', `/guilds/${GUILD}/members/${ID}`], ['PUT DELETE', `/guilds/${GUILD}/members/${ID}/roles/${ID}`], ['GET', `/guilds/${GUILD}/roles`],
].map(([m, p]) => [m.split(' '), new RegExp('^' + p + '$')]);
const say = (status, message) => new Response(JSON.stringify({ message }), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-lspd-relay': '1' } });

export async function onRequest({ request }) {
  const url = new URL(request.url), path = decodeURIComponent(url.pathname.slice('/api/discord'.length)), auth = request.headers.get('authorization') || '';
  if (!/^Bot [\w.-]{40,120}$/.test(auth)) return say(401, 'A bot token is needed.');
  if (!ALLOW.some(([m, re]) => m.includes(request.method) && re.test(path))) return say(403, 'The MDT relay does not pass on this call.');
  const headers = { authorization: auth, 'user-agent': 'DiscordBot (https://lspdisthebest.net, 1.0)' };
  for (const h of ['content-type', 'x-audit-log-reason']) if (request.headers.get(h)) headers[h] = request.headers.get(h);
  const body = request.method === 'GET' ? undefined : await request.arrayBuffer();   // bytes, so attached files get through untouched
  let r; try { r = await fetch('https://discord.com/api/v10' + path + url.search, { method: request.method, headers, body }); } catch (_) { return say(502, 'Discord could not be reached.'); }
  const out = { 'content-type': r.headers.get('content-type') || 'application/json', 'cache-control': 'no-store', 'x-lspd-relay': '1' };
  if (r.headers.get('retry-after')) out['retry-after'] = r.headers.get('retry-after');
  return new Response(r.status === 204 ? null : await r.text(), { status: r.status, headers: out });
}
