// Gestion Plus : activation et contrôle d'une licence Chariow (côté serveur uniquement).
import { getStore } from '@netlify/blobs';
import { createHash } from 'node:crypto';

const PRODUIT = 'prd_rma1ig4w';
const API = 'https://api.chariow.com/v1/licenses/';
const JOUR = 24 * 60 * 60 * 1000;
const HORS_LIGNE = 7 * JOUR; // accès maximal après la dernière vérification
const COOKIE = 'gp_session';
// Réponses qui retirent l'accès à un appareil déjà activé.
const REFUS = ['cle_invalide', 'autre_produit', 'revoquee', 'expiree', 'autre_appareil'];

const MESSAGES = {
  ok: [200, 'Licence valide. Cet appareil est activé.'],
  requete: [400, 'Saisissez une clé de licence valide.'],
  methode: [405, 'Méthode non autorisée.'],
  non_active: [401, 'Saisissez votre clé de licence.'],
  cle_invalide: [403, 'Clé introuvable. Vérifiez la clé reçue par e-mail.'],
  autre_produit: [403, 'Cette clé ne correspond pas à Gestion Plus.'],
  revoquee: [403, 'Cette licence a été révoquée. Contactez le vendeur.'],
  expiree: [403, 'Cette licence a expiré.'],
  autre_appareil: [403, 'Cette licence est déjà utilisée sur un autre appareil. Contactez le vendeur.'],
  configuration: [500, 'Activation indisponible (configuration). Contactez le vendeur.'],
  indisponible: [503, 'Service momentanément indisponible. Réessayez dans quelques minutes.'],
};

class Refus extends Error {
  constructor(code) { super(code); this.code = code; }
}

function repondre(code, { jusqu, cookie } = {}) {
  const [status, message] = MESSAGES[code];
  const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
  if (cookie !== undefined) {
    const duree = cookie ? 34560000 : 0;
    headers['set-cookie'] = `${COOKIE}=${cookie}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${duree}`;
  }
  return new Response(JSON.stringify({ ok: code === 'ok', code, message, jusqu }), { status, headers });
}

// Session signée par le serveur. Le même format est vérifié dans netlify/edge-functions/garde.js.
const b64 = (octets) => Buffer.from(octets).toString('base64url');

async function cleSignature(apiKey) {
  return crypto.subtle.importKey('raw', new TextEncoder().encode(apiKey),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

async function creerJeton(donnees, apiKey) {
  const corps = b64(JSON.stringify(donnees));
  const signature = await crypto.subtle.sign('HMAC', await cleSignature(apiKey),
    new TextEncoder().encode('gp-session-v1.' + corps));
  return corps + '.' + b64(new Uint8Array(signature));
}

async function lireJeton(request, apiKey) {
  const brut = (request.headers.get('cookie') || '').match(/(?:^|;\s*)gp_session=([^;]+)/)?.[1];
  const [corps, signature] = (brut || '').split('.');
  if (!corps || !signature) return null;
  const valide = await crypto.subtle.verify('HMAC', await cleSignature(apiKey),
    Buffer.from(signature, 'base64url'), new TextEncoder().encode('gp-session-v1.' + corps));
  return valide ? JSON.parse(Buffer.from(corps, 'base64url').toString()) : null;
}

async function chariow(chemin, apiKey, corps) {
  let r;
  try {
    r = await fetch(API + chemin, {
      method: corps ? 'POST' : 'GET',
      headers: {
        authorization: 'Bearer ' + apiKey,
        accept: 'application/json',
        ...(corps ? { 'content-type': 'application/json' } : {}),
      },
      body: corps ? JSON.stringify(corps) : undefined,
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    throw new Refus('indisponible');
  }
  const json = await r.json().catch(() => null);
  if (r.status === 401 || r.status === 403 || r.status === 422) throw new Refus('configuration');
  if (r.status === 429 || r.status >= 500) throw new Refus('indisponible');
  return { status: r.status, data: json?.data, message: String(json?.message || '') };
}

// Cet appareil figure-t-il déjà dans l'historique Chariow de la licence ?
async function dejaActiveIci(cle, appareil, apiKey) {
  const r = await chariow(cle + '/activations?per_page=100', apiKey);
  if (r.status !== 200 || !Array.isArray(r.data)) throw new Refus('indisponible');
  return r.data.some((a) => a?.activated_by?.device === appareil);
}

async function activer(cle, appareil, apiKey, registre, renouvellement = false) {
  const chemin = encodeURIComponent(cle);

  // 1. La licence existe-t-elle, pour le bon produit, et reste-t-elle valable ?
  const lecture = await chariow(chemin, apiKey);
  if (lecture.status === 404) return 'cle_invalide';
  const licence = lecture.data;
  if (lecture.status !== 200 || !licence) return 'indisponible';
  if (licence.product?.id !== PRODUIT) return 'autre_produit';
  if (licence.status === 'revoked' || licence.revoked_at) return 'revoquee';
  if (licence.status === 'expired' || licence.is_expired) return 'expiree';
  if (!['pending_activation', 'active'].includes(licence.status)) return 'cle_invalide';

  // 2. Quel appareil est lié à cette licence ?
  const id = createHash('sha256').update(cle).digest('hex');
  const fiche = await registre.getWithMetadata(id, { type: 'json' });
  if (fiche?.data?.appareil) {
    return fiche.data.appareil === appareil ? 'ok' : 'autre_appareil';
  }

  // 3. Aucune liaison. Une fiche vide signifie : appareil libéré par le vendeur.
  // L'ancien appareil ne doit pas la reprendre automatiquement.
  if (fiche && renouvellement) return 'autre_appareil';
  if (!fiche) {
    if (licence.activations?.count === 0) {
      const a = await chariow(chemin + '/activate', apiKey, { device_identifier: appareil });
      if (a.status !== 200) {
        if (/revoked/i.test(a.message)) return 'revoquee';
        if (/expired/i.test(a.message)) return 'expiree';
        if (!/limit/i.test(a.message)) return 'configuration';
        if (!(await dejaActiveIci(chemin, appareil, apiKey))) return 'autre_appareil';
      }
    } else if (!(await dejaActiveIci(chemin, appareil, apiKey))) {
      return 'autre_appareil';
    }
  }

  // 4. Lier l'appareil, sans écraser une liaison faite au même instant.
  const ecriture = await registre.setJSON(
    id,
    { appareil, le: new Date().toISOString() },
    fiche ? { onlyIfMatch: fiche.etag } : { onlyIfNew: true },
  );
  if (ecriture.modified) return 'ok';
  const actuelle = await registre.get(id, { type: 'json' });
  return actuelle?.appareil === appareil ? 'ok' : 'autre_appareil';
}

async function ouvrirSession(cle, appareil, apiKey) {
  const maintenant = Date.now();
  const exp = maintenant + HORS_LIGNE;
  const jeton = await creerJeton({ cle, appareil, v: maintenant, exp }, apiKey);
  return repondre('ok', { jusqu: exp, cookie: jeton });
}

export default async (request, context) => {
  if (request.method !== 'POST') return repondre('methode');

  const apiKey = Netlify.env.get('CHARIOW_API_KEY')?.trim();
  if (!apiKey) return repondre('configuration');

  const production = context?.deploy?.context === 'production';
  const renouvellement = new URL(request.url).pathname === '/api/session';

  try {
    let cle;
    let appareil;
    if (renouvellement) {
      const session = await lireJeton(request, apiKey);
      if (!session) return repondre('non_active', { cookie: '' });
      // En production : un contrôle Chariow par jour. En essai : à chaque fois.
      const intervalle = production ? JOUR : 0;
      if (Date.now() - session.v < intervalle && Date.now() < session.exp) {
        return repondre('ok', { jusqu: session.exp });
      }
      ({ cle, appareil } = session);
    } else {
      const corps = await request.json().catch(() => null);
      cle = typeof corps?.cle === 'string' ? corps.cle.trim() : '';
      appareil = typeof corps?.appareil === 'string' ? corps.appareil : '';
      if (!/^[A-Za-z0-9-]{6,64}$/.test(cle) || !/^[A-Za-z0-9-]{16,100}$/.test(appareil)) {
        return repondre('requete');
      }
    }

    // Les essais (prévisualisations) ont leur propre registre.
    const registre = getStore({ name: production ? 'licences' : 'licences-test', consistency: 'strong' });
    const code = await activer(cle, appareil, apiKey, registre, renouvellement);
    if (code === 'ok') return await ouvrirSession(cle, appareil, apiKey);
    return repondre(code, renouvellement && REFUS.includes(code) ? { cookie: '' } : {});
  } catch (e) {
    if (e instanceof Refus) return repondre(e.code);
    console.error('Licence : erreur', e?.name); // ne jamais journaliser la clé
    return repondre('indisponible');
  }
};

export const config = {
  path: ['/api/activate', '/api/session'],
  rateLimit: { windowLimit: 30, windowSize: 60, aggregateBy: ['ip', 'domain'] },
};
