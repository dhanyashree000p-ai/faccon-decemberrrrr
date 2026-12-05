const { createRemoteJWKSet, jwtVerify } = require('jose');

let jwks = null;
function clerkJwks() {
  const secret = process.env.CLERK_SECRET_KEY;
  if (!secret) throw new Error('Clerk is not configured');
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL('https://api.clerk.com/v1/jwks'), {
      headers: { Authorization: `Bearer ${secret}`, 'User-Agent': 'fac-con-auth' },
      cacheMaxAge: 3600000
    });
  }
  return jwks;
}

function bearerToken(req) {
  const header = req.headers.authorization || '';
  return header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
}

async function verifyClerkToken(token) {
  if (!token) throw new Error('Authentication required');
  const { payload } = await jwtVerify(token, clerkJwks(), { algorithms: ['RS256'], clockTolerance: 5 });
  if (!payload.sub) throw new Error('Invalid authentication token');
  return payload;
}

async function getClerkUser(userId) {
  const secret = process.env.CLERK_SECRET_KEY;
  if (!secret) throw new Error('Clerk is not configured');
  const response = await fetch(`https://api.clerk.com/v1/users/${encodeURIComponent(userId)}`, {
    headers: {
      Authorization: `Bearer ${secret}`,
      'User-Agent': 'fac-con-auth'
    }
  });
  if (!response.ok) throw new Error('Unable to validate the Clerk account');
  return response.json();
}

function primaryEmail(clerkUser) {
  const address = (clerkUser.email_addresses || []).find(
    item => item.id === clerkUser.primary_email_address_id
  ) || (clerkUser.email_addresses || [])[0];
  return address?.email_address?.trim().toLowerCase() || '';
}

function emailVerified(clerkUser) {
  const address = (clerkUser.email_addresses || []).find(
    item => item.id === clerkUser.primary_email_address_id
  ) || (clerkUser.email_addresses || [])[0];
  return address?.verification?.status === 'verified';
}

async function authenticateRequest(req, db) {
  const token = bearerToken(req);
  const claims = await verifyClerkToken(token);
  const clerkUser = await getClerkUser(claims.sub);
  const email = primaryEmail(clerkUser);
  if (!email || !emailVerified(clerkUser)) throw new Error('Email verification is required');
  const account = db.resolveAuthUser({
    clerk_user_id: claims.sub,
    email,
    full_name: [clerkUser.first_name, clerkUser.last_name].filter(Boolean).join(' ')
  });
  return {
    clerk_user_id: claims.sub,
    email,
    full_name: account.full_name || [clerkUser.first_name, clerkUser.last_name].filter(Boolean).join(' '),
    account,
    claims,
    clerk_user: clerkUser
  };
}

module.exports = { authenticateRequest, bearerToken, primaryEmail };
