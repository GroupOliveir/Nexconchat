import { createClient } from '@supabase/supabase-js';

const url: unknown = import.meta.env.VITE_NEXTCHAT_SUPABASE_URL;
const key: unknown = import.meta.env.VITE_NEXTCHAT_SUPABASE_ANON_KEY;

if (typeof url !== 'string' || !url || typeof key !== 'string' || !key) {
  throw new Error('Defina VITE_NEXTCHAT_SUPABASE_URL e VITE_NEXTCHAT_SUPABASE_ANON_KEY no .env.local.');
}

export const supabase = createClient(url, key, { auth: { storageKey: 'nexchat_auth' } });
