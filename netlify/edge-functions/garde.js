// Gestion Plus : sans session valide, l'application n'est pas envoyée au visiteur.
const PUBLIC = new Set([
  '/activation.html', '/activation', '/licence.js', '/sw.js', '/manifest.webmanifest',
  '/logo-192.png', '/logo-512.png', '/logo-maskable-192.png', '/logo-maskable-512.png',
  '/favicon.ico', '/api/activate', '/api/session',
]);

function octets(texte) {
  const b = atob(texte.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}

async function sessionValide(request) {
  try {
    const apiKey = Netlify.env.get('CHARIOW_API_KEY')?.trim();
    const brut = (request.headers.get('cookie') || '').match(/(?:^|;\s*)gp_session=([^;]+)/)?.[1];
    const [corps, signature] = (brut || '').split('.');
    if (!apiKey || !corps || !signature) return false;
    const encodeur = new TextEncoder();
    const cle = await crypto.subtle.importKey('raw', encodeur.encode(apiKey),
      { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    const ok = await crypto.subtle.verify('HMAC', cle, octets(signature),
      encodeur.encode('gp-session-v1.' + corps));
    return ok && Date.now() < JSON.parse(new TextDecoder().decode(octets(corps))).exp;
  } catch {
    return false;
  }
}

export default async (request) => {
  const url = new URL(request.url);
  if (PUBLIC.has(url.pathname) || (await sessionValide(request))) return; // laisser passer
  return new Response(null, {
    status: 302,
    headers: { location: '/activation.html', 'cache-control': 'no-store' },
  });
};

export const config = { path: '/*' };
