import { createClient } from '@supabase/supabase-js';
import { HttpError } from './media.js';

function checkAvailability(error) {
  if (error?.status === 0 || error?.status >= 500) {
    throw new HttpError(503, 'Sign-in is temporarily unavailable. Try again.');
  }
  if (error?.status === 429) throw new HttpError(429, 'Too many authentication requests. Try again later.');
}

export function cloudAuth({ url, key, adminUserId }) {
  const createAuth = () => createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  }).auth;
  const verifier = createAuth();

  function sessionResult({ data, error }, message) {
    checkAvailability(error);
    if (error || !data.session) throw new HttpError(401, message);
    if (data.user?.id !== adminUserId) throw new HttpError(403, 'This account does not have admin access.');
    return {
      token: data.session.access_token,
      refreshToken: data.session.refresh_token,
      expiresAt: data.session.expires_at,
      email: data.user.email,
    };
  }

  return {
    async login(email, password) {
      const result = await createAuth().signInWithPassword({ email, password });
      return sessionResult(result, 'Couldn’t sign in. Check your email and password.');
    },
    async refresh(refreshToken) {
      const result = await createAuth().refreshSession({ refresh_token: refreshToken });
      return sessionResult(result, 'Your session has expired. Sign in again.');
    },
    async authorize(token) {
      const { data, error } = await verifier.getUser(token);
      checkAvailability(error);
      return !error && data.user?.id === adminUserId;
    },
    async logout(token) {
      const { error } = await verifier.admin.signOut(token, 'local');
      checkAvailability(error);
      if (error) throw new HttpError(401, 'Your session has expired. Sign in again.');
    },
  };
}
