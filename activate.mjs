// Gestion Plus : activation d'une licence Chariow (côté serveur uniquement).
import { getStore } from '@netlify/blobs';
import { createHash } from 'node:crypto';

const PRODUIT = 'prd_rma1ig4w';
const API = 'https://api.chariow.com/v1/licenses/';

const MESSAGES = {
  ok: [200, 'Licence valide. Cet appareil est activé.'],
  requete: [400, 'Saisissez une clé de licence valide.'],
  methode: [405, 'Méthode non autorisée.'],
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

function repondre(code) {
  const [status, message] = MESSAGES[code];
  return new Response(JSON.stringify({ ok: code === 'ok', code, message }), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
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

async function activer(cle, appareil, apiKey, registre) {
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

export default async (request, context) => {
  if (request.method !== 'POST') return repondre('methode');

  const corps = await request.json().catch(() => null);
  const cle = typeof corps?.cle === 'string' ? corps.cle.trim() : '';
  const appareil = typeof corps?.appareil === 'string' ? corps.appareil : '';
  if (!/^[A-Za-z0-9-]{6,64}$/.test(cle) || !/^[A-Za-z0-9-]{16,100}$/.test(appareil)) {
    return repondre('requete');
  }

  const apiKey = Netlify.env.get('CHARIOW_API_KEY')?.trim();
  if (!apiKey) return repondre('configuration');

  try {
    // Les essais (prévisualisations) ont leur propre registre.
    const nom = context?.deploy?.context === 'production' ? 'licences' : 'licences-test';
    const registre = getStore({ name: nom, consistency: 'strong' });
    return repondre(await activer(cle, appareil, apiKey, registre));
  } catch (e) {
    if (e instanceof Refus) return repondre(e.code);
    console.error('Activation : erreur', e?.name); // ne jamais journaliser la clé
    return repondre('indisponible');
  }
};

export const config = {
  path: '/api/activate',
  rateLimit: { windowLimit: 10, windowSize: 60, aggregateBy: ['ip', 'domain'] },
};
