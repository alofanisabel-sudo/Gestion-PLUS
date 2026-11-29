// Gestion Plus : contrôle de la licence à l'ouverture. Ne touche jamais aux données de l'application.
(() => {
  const ETAT = 'gp_licence';
  const REFUS = ['non_active', 'cle_invalide', 'autre_produit', 'revoquee', 'expiree', 'autre_appareil'];
  const page = document.documentElement;
  let enCours = false;

  const lire = () => { try { return JSON.parse(localStorage.getItem(ETAT)); } catch { return null; } };
  const garder = (e) => { try { localStorage.setItem(ETAT, JSON.stringify(e)); } catch {} };
  // Valable 7 jours ; une horloge reculée de plus d'une heure annule la tolérance.
  const valable = (e) => !!e && Date.now() < e.jusqu && Date.now() > e.vu - 3600000;
  const bloquer = (motif) => location.replace('/activation.html?motif=' + motif);

  if (!valable(lire())) page.style.visibility = 'hidden';

  async function controler() {
    if (enCours) return;
    enCours = true;
    try {
      const r = await fetch('/api/session', { method: 'POST', cache: 'no-store', signal: AbortSignal.timeout(10000) });
      const d = await r.json();
      if (d.ok) {
        garder({ jusqu: d.jusqu, vu: Date.now() });
        page.style.visibility = '';
      } else if (REFUS.includes(d.code)) {
        try { localStorage.removeItem(ETAT); } catch {}
        bloquer(d.code);
      } else {
        throw new Error(d.code);
      }
    } catch {
      // Hors ligne ou service indisponible.
      const e = lire();
      if (valable(e)) {
        garder({ jusqu: e.jusqu, vu: Math.max(e.vu, Date.now()) });
        page.style.visibility = '';
      } else {
        bloquer('hors_ligne');
      }
    } finally {
      enCours = false;
    }
  }

  controler();
  addEventListener('online', controler);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) controler(); });
})();
