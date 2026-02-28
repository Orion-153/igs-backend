/* ════════════════════════════════════════════════════════════════
   IGS — BACKEND OAUTH2 DISCORD
   Hébergement : Render.com (gratuit)
   npm install express firebase-admin node-fetch cors dotenv
   ════════════════════════════════════════════════════════════════ */

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const fetch = (...args) => import('node-fetch').then(({ default: f }) => f(...args));
const admin = require('firebase-admin');

const app = express();
const PORT = process.env.PORT || 3000;

// ── Firebase Admin ────────────────────────────────────────────
admin.initializeApp({
  credential: admin.credential.cert({
    projectId: process.env.FIREBASE_PROJECT_ID,
    clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
    privateKey: process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n'),
  }),
});
const db = admin.firestore();

// ── Middleware ────────────────────────────────────────────────
app.use(cors({
  origin: process.env.SITE_URL, // ex: https://ton-site.com ou http://localhost
  credentials: true,
}));
app.use(express.json());

// ── Config Discord ────────────────────────────────────────────
const DISCORD_CLIENT_ID     = process.env.DISCORD_CLIENT_ID;
const DISCORD_CLIENT_SECRET = process.env.DISCORD_CLIENT_SECRET;
const REDIRECT_URI          = process.env.DISCORD_REDIRECT_URI; 
// ex: https://ton-backend.onrender.com/auth/discord/callback

// ════════════════════════════════════════════════════════════════
// ROUTE 1 — Générer l'URL d'autorisation Discord
// GET /auth/discord/url?action=register|login
// ════════════════════════════════════════════════════════════════
app.get('/auth/discord/url', (req, res) => {
  const action = req.query.action || 'register'; // 'register' ou 'login'
  const state  = Buffer.from(JSON.stringify({ action, ts: Date.now() })).toString('base64');

  const params = new URLSearchParams({
    client_id:     DISCORD_CLIENT_ID,
    redirect_uri:  REDIRECT_URI,
    response_type: 'code',
    scope:         'identify',
    state,
    prompt:        'consent',
  });

  const url = `https://discord.com/oauth2/authorize?${params}`;
  res.json({ url });
});

// ════════════════════════════════════════════════════════════════
// ROUTE 2 — Callback Discord OAuth2
// GET /auth/discord/callback?code=...&state=...
// ════════════════════════════════════════════════════════════════
app.get('/auth/discord/callback', async (req, res) => {
  const { code, state } = req.query;

  if (!code) {
    return res.redirect(`${process.env.SITE_URL}?discord_error=no_code`);
  }

  let action = 'register';
  try {
    const decoded = JSON.parse(Buffer.from(state, 'base64').toString());
    action = decoded.action || 'register';
  } catch { /* state invalide, on continue */ }

  try {
    // 1. Échanger le code contre un access_token
    const tokenRes = await fetch('https://discord.com/api/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id:     DISCORD_CLIENT_ID,
        client_secret: DISCORD_CLIENT_SECRET,
        grant_type:    'authorization_code',
        code,
        redirect_uri:  REDIRECT_URI,
      }),
    });

    const tokenData = await tokenRes.json();
    if (!tokenData.access_token) {
      console.error('Token error:', tokenData);
      return res.redirect(`${process.env.SITE_URL}?discord_error=token_failed`);
    }

    // 2. Récupérer le profil Discord
    const userRes = await fetch('https://discord.com/api/users/@me', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    const discordUser = await userRes.json();

    if (!discordUser.id) {
      return res.redirect(`${process.env.SITE_URL}?discord_error=user_failed`);
    }

    const discordId       = discordUser.id;
    const discordUsername = discordUser.username;

    // 3. Rediriger vers le site avec les infos Discord (en paramètres URL sécurisés)
    //    Le site va ensuite finaliser l'inscription ou la connexion
    const payload = Buffer.from(JSON.stringify({ discordId, discordUsername, action })).toString('base64');
    return res.redirect(`${process.env.SITE_URL}?discord_payload=${payload}`);

  } catch (err) {
    console.error('OAuth callback error:', err);
    return res.redirect(`${process.env.SITE_URL}?discord_error=server_error`);
  }
});

// ════════════════════════════════════════════════════════════════
// ROUTE 3 — Vérifier si un Discord ID est déjà lié
// GET /auth/discord/check/:discordId
// ════════════════════════════════════════════════════════════════
app.get('/auth/discord/check/:discordId', async (req, res) => {
  try {
    const snap = await db.collection('inspecteurs')
      .where('discordId', '==', req.params.discordId)
      .limit(1)
      .get();

    if (snap.empty) {
      return res.json({ linked: false });
    }

    const data = snap.docs[0].data();
    return res.json({
      linked: true,
      matricule: data.matricule,
      firstName: data.firstName,
      lastName: data.lastName,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ════════════════════════════════════════════════════════════════
// ROUTE 4 — Lier un Discord ID à un compte existant (connexion)
// POST /auth/discord/link
// Body: { uid, discordId, discordUsername }
// ════════════════════════════════════════════════════════════════
app.post('/auth/discord/link', async (req, res) => {
  const { uid, discordId, discordUsername } = req.body;
  if (!uid || !discordId) {
    return res.status(400).json({ error: 'uid et discordId requis' });
  }

  try {
    // Vérifier que le Discord n'est pas déjà lié à un AUTRE compte
    const existing = await db.collection('inspecteurs')
      .where('discordId', '==', discordId)
      .limit(1)
      .get();

    if (!existing.empty && existing.docs[0].id !== uid) {
      return res.status(409).json({ error: 'Ce compte Discord est déjà lié à un autre inspecteur' });
    }

    await db.collection('inspecteurs').doc(uid).update({
      discordId,
      discordUsername: discordUsername || '',
      discordLinkedAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ── Health check ──────────────────────────────────────────────
app.get('/', (req, res) => res.json({ status: 'IGS OAuth2 Backend OK' }));

app.listen(PORT, () => console.log(`✅ IGS Backend démarré sur le port ${PORT}`));