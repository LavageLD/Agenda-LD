// Demande de connexion Jobber (OAuth + PKCE), comme dans leur documentation
const crypto = require('crypto');
const verifier = () => crypto.randomBytes(48).toString('base64url');
const challenge = v => crypto.createHash('sha256').update(v).digest('base64url');
const JCB = 'https://northamerica-northeast1-agenda-ld-bfbd3.cloudfunctions.net/jobberAuth';
const authUrl = (clientId, state, cv) => 'https://api.getjobber.com/api/oauth/authorize?' + new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: JCB, state, code_challenge: challenge(cv), code_challenge_method: 'S256' });
module.exports = { verifier, challenge, authUrl, JCB };
