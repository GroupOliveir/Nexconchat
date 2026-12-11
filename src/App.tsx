import type { Session } from '@supabase/supabase-js';
import { useEffect, useState, type FormEvent } from 'react';
import { supabase } from './lib/supabase.ts';

export function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    void supabase.auth.getSession().then(({ data }) => setSession(data.session));
    const { data } = supabase.auth.onAuthStateChange((_event, next) => setSession(next));
    return () => data.subscription.unsubscribe();
  }, []);

  async function signIn(event: FormEvent) {
    event.preventDefault();
    setError('');
    const result = await supabase.auth.signInWithPassword({ email: email.trim(), password });
    if (result.error) setError('Não foi possível entrar. Confira e-mail e senha.');
  }

  if (session) {
    return (
      <main className="card">
        <h1>NexChat</h1>
        <p>Você entrou como {session.user.email}.</p>
        <p>A caixa de entrada está em construção.</p>
        <button onClick={() => void supabase.auth.signOut()}>Sair</button>
      </main>
    );
  }

  return (
    <form className="card" onSubmit={signIn}>
      <h1>NexChat</h1>
      <label>
        E-mail
        <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
      </label>
      <label>
        Senha
        <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required />
      </label>
      {error && <p role="alert">{error}</p>}
      <button type="submit">Entrar</button>
    </form>
  );
}
