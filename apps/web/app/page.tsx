'use client';

import { useState, useEffect } from 'react';

export default function Home() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [fullName, setFullName] = useState('');
  const [message, setMessage] = useState('');
  const [isSignup, setIsSignup] = useState(false);
  const [user, setUser] = useState<{ id: string; email: string; fullName: string } | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    checkSession();
  }, []);

  const checkSession = async () => {
    try {
      const res = await fetch('/api/auth/me');
      if (res.ok) {
        const data = await res.json();
        setUser(data.user);
      }
    } catch (err) {
      // Not authenticated
    } finally {
      setLoading(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setMessage('Processing...');

    const endpoint = isSignup ? '/api/auth/signup' : '/api/auth/login';
    const body = isSignup ? { email, password, fullName } : { email, password };

    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

      const data = await res.json();

      if (res.ok) {
        setMessage(isSignup ? 'Account created! You can now login.' : 'Logged in successfully!');
        if (!isSignup) {
          checkSession();
        }
      } else {
        setMessage(data?.error?.message || 'An error occurred.');
      }
    } catch (err) {
      setMessage('Network error. Is the dev server running?');
    }
  };

  const handleLogout = async () => {
    setMessage('Logging out...');
    try {
      const res = await fetch('/api/auth/logout', { method: 'POST' });
      if (res.ok) {
        setUser(null);
        setMessage('Logged out.');
      }
    } catch (err) {
      setMessage('Logout error.');
    }
  };

  if (loading) {
    return <div style={{ padding: '20px', fontFamily: 'sans-serif' }}>Loading...</div>;
  }

  if (user) {
    return (
      <div style={{ maxWidth: '400px', margin: '50px auto', padding: '20px', fontFamily: 'sans-serif' }}>
        <h1>Agentic SaaS</h1>
        <h2>Welcome, {user.fullName || user.email}!</h2>
        <p>You are authenticated.</p>
        <p><strong>Email:</strong> {user.email}</p>
        <p>
          <a
            href="/research"
            style={{
              display: 'inline-block',
              padding: '12px 20px',
              fontSize: '16px',
              backgroundColor: '#0070f3',
              color: 'white',
              textDecoration: 'none',
              borderRadius: '5px',
              marginRight: '8px',
            }}
          >
            Research a Company
          </a>
        </p>
        <button
          onClick={handleLogout}
          style={{
            padding: '12px 20px',
            fontSize: '16px',
            backgroundColor: '#dc2626',
            color: 'white',
            border: 'none',
            borderRadius: '5px',
            cursor: 'pointer',
          }}
        >
          Logout
        </button>
        {message && <p style={{ marginTop: '15px', color: '#666' }}>{message}</p>}
      </div>
    );
  }

  return (
    <div style={{ maxWidth: '400px', margin: '50px auto', padding: '20px', fontFamily: 'sans-serif' }}>
      <h1>Agentic SaaS</h1>
      <h2>{isSignup ? 'Create Account' : 'Login'}</h2>

      <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
        {isSignup && (
          <input
            type="text"
            placeholder="Full Name"
            value={fullName}
            onChange={(e) => setFullName(e.target.value)}
            style={{ padding: '10px', fontSize: '16px' }}
          />
        )}
        <input
          type="email"
          placeholder="Email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          required
          style={{ padding: '10px', fontSize: '16px' }}
        />
        <input
          type="password"
          placeholder="Password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          required
          minLength={8}
          style={{ padding: '10px', fontSize: '16px' }}
        />
        <button
          type="submit"
          style={{
            padding: '12px',
            fontSize: '16px',
            backgroundColor: '#0070f3',
            color: 'white',
            border: 'none',
            borderRadius: '5px',
            cursor: 'pointer',
          }}
        >
          {isSignup ? 'Sign Up' : 'Login'}
        </button>
      </form>

      <button
        onClick={() => setIsSignup(!isSignup)}
        style={{
          marginTop: '15px',
          background: 'none',
          border: 'none',
          color: '#0070f3',
          cursor: 'pointer',
          textDecoration: 'underline',
        }}
      >
        {isSignup ? 'Already have an account? Login' : 'Need an account? Sign Up'}
      </button>

      {message && (
        <p style={{ marginTop: '20px', padding: '10px', backgroundColor: '#f0f0f0', borderRadius: '5px' }}>
          {message}
        </p>
      )}
    </div>
  );
}
