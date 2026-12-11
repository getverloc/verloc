import { useEffect, useState, type ReactNode } from 'react';
import { ArrowRight, KeyRound, Loader2, LockKeyhole, Network, ShieldCheck, TriangleAlert } from 'lucide-react';
import { getSession, login, setup, type Session } from '../api';
import { MicroSlats } from './MicroSlats';
import { Button } from './ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card';
import { Field, FieldLabel } from './ui/field';
import { Input } from './ui/input';

export default function Auth({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [token, setToken] = useState('');
  const load = async () => {
    setError('');
    try { setSession(await getSession()); } catch (e) { setError(e instanceof Error ? e.message : 'Unable to load session'); }
  };
  useEffect(() => {
    let active = true;
    getSession().then((next) => { if (active) setSession(next); }).catch((e) => {
      if (active) setError(e instanceof Error ? e.message : 'Unable to load session');
    });
    const expired = () => { setSession({ authenticated: false, setup_required: false }); setError('Your session expired. Sign in again.'); };
    const signedOut = () => { setSession({ authenticated: false, setup_required: false }); };
    window.addEventListener('verloc:unauthorized', expired);
    window.addEventListener('verloc:logout', signedOut);
    return () => { active = false; window.removeEventListener('verloc:unauthorized', expired); window.removeEventListener('verloc:logout', signedOut); };
  }, []);
  if (session?.authenticated) return children;
  const title = !session ? 'Connecting to gateway' : session.setup_required ? 'Set up owner access' : 'Sign in to Verloc';
  return (
    <MicroSlats className="h-dvh overflow-x-hidden overflow-y-auto">
      <div className="flex min-h-full flex-col">
        <header className="flex shrink-0 items-center justify-between gap-4 border-b border-border px-4 py-3.5 sm:px-6 sm:py-4 md:px-10">
          <div className="flex items-center gap-3">
            <div className="brand-mark" aria-hidden="true"><img src="/dash/logo.png" alt="" /></div>
            <div className="flex items-center gap-2.5">
              <span className="font-heading text-[19px] font-medium tracking-[0.02em] text-foreground">verloc</span>
              <span className="hidden border border-border bg-edge-950 px-2 py-0.5 font-mono text-[10px] uppercase tracking-wider text-edge-400 sm:inline">Control Plane</span>
            </div>
          </div>
          <span className="hidden font-mono text-[11px] text-edge-500 sm:inline">Self-hosted · OpenAI-compatible gateway</span>
          <LockKeyhole className="size-4 text-edge-500 sm:hidden" aria-hidden="true" />
        </header>
        <main className="mx-auto grid w-full max-w-[1220px] flex-1 items-center gap-8 px-4 py-6 sm:gap-12 sm:px-6 sm:py-10 lg:grid-cols-[1.08fr_0.92fr] lg:gap-16 lg:px-12 lg:py-16">
          <section className="hidden lg:block" aria-label="Gateway architecture">
            <div className="console-section-marker console-kicker text-primary">LLM Gateway</div>
            <h1 className="mt-5 font-heading text-[40px] leading-[1.15] font-medium tracking-[0.01em] text-foreground">
              Unified routing &amp;<br />
              <span className="text-edge-400">observability control plane</span>
            </h1>
            <p className="mt-4 max-w-[440px] text-[13.5px] leading-relaxed text-edge-400">
              Manage upstream provider credentials, deterministic model routing, scoped client API keys, and real-time cost and latency telemetry from a single self-hosted binary.
            </p>
            <div className="frame-fade my-9 max-w-[480px] border border-border bg-card p-5">
              <div className="mb-4 flex items-center justify-between font-mono text-[10px] font-medium uppercase tracking-wider text-edge-500">
                <span>Request topology</span>
                <span className="text-primary">Zero-copy proxy</span>
              </div>
              <div className="flex items-center gap-2.5">
                <div className="border border-border bg-edge-950 px-3.5 py-3 font-mono text-[11.5px] text-edge-200">Applications</div>
                <div className="h-px min-w-4 flex-1 bg-border" />
                <div className="border border-primary/40 bg-primary/10 px-4 py-3 font-mono text-[12px] font-medium text-primary">verloc</div>
                <div className="h-px min-w-4 flex-1 bg-border" />
                <div className="border border-cyber-purple/35 bg-cyber-purple/10 px-3.5 py-3 font-mono text-[11.5px] text-cyber-purple">Providers</div>
              </div>
              <div className="mt-3.5 flex items-center justify-between font-mono text-[10.5px] text-edge-500">
                <span>Scoped keys · RPM / TPM limits</span>
                <span>Failover · Weighted &amp; EWMA</span>
              </div>
            </div>
            <div className="flex max-w-[480px] items-start gap-3 border-t border-border pt-5">
              <ShieldCheck className="mt-0.5 size-4 shrink-0 text-primary" strokeWidth={1.75} aria-hidden="true" />
              <div>
                <div className="text-[12.5px] font-medium text-edge-200">Metadata-only telemetry</div>
                <p className="mt-0.5 text-[12px] leading-relaxed text-edge-500">Prompts and completions stream directly to configured upstreams and are never written to the analytics database.</p>
              </div>
            </div>
          </section>
          <section className="mx-auto w-full max-w-[420px]" aria-label="Owner authentication">
            <Card className="bg-popover [--card-spacing:--spacing(4)] sm:[--card-spacing:--spacing(6)]">
              <CardHeader>
                <div className="mb-2 flex size-9 items-center justify-center border border-primary/35 bg-primary/10 text-primary">
                  <KeyRound className="size-4" strokeWidth={1.75} aria-hidden="true" />
                </div>
                <CardTitle className="text-[19px] tracking-[0.01em] sm:text-[20px]">{title}</CardTitle>
                <CardDescription>
                  {session?.setup_required ? 'Create the single-owner account to initialize your gateway.' : 'Authenticate to manage providers, models, keys, and telemetry.'}
                </CardDescription>
              </CardHeader>
              <CardContent>
                <form className="space-y-4" onSubmit={async (event) => {
                  event.preventDefault();
                  if (!session) return;
                  if (session.setup_required && (password.length < 12 || password !== confirmation)) { setError('Use at least 12 characters and make sure both passwords match.'); return; }
                  setBusy(true); setError('');
                  try {
                    const next = session.setup_required ? await setup(token, password) : await login(password);
                    setPassword(''); setConfirmation(''); setToken(''); setSession(next);
                  } catch (e) { setError(e instanceof Error ? e.message : 'Sign in failed'); }
                  finally { setBusy(false); }
                }}>
                  {error && (
                    <div role="alert" className="flex items-start gap-2 border border-destructive/40 bg-destructive/10 p-3 text-[12px] leading-relaxed text-destructive">
                      <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                      <span>{error}</span>
                    </div>
                  )}
                  {!session ? (
                    <>
                      <p className="text-[12px] leading-relaxed text-edge-400">Checking the owner session with the gateway…</p>
                      <Button variant="outline" className="w-full" onClick={() => void load()}><Network aria-hidden="true" />Retry connection</Button>
                    </>
                  ) : (
                    <>
                      {session.setup_required && (
                        <>
                          <p className="border border-cyber-blue/30 bg-cyber-blue/8 px-3 py-2.5 text-[11.5px] leading-relaxed text-edge-300">
                            Read the one-time setup token from the host&apos;s private token file (default: <code className="break-all font-mono text-edge-100">verloc-data/setup.token</code>).
                          </p>
                          <Field>
                            <FieldLabel htmlFor="verloc-setup-token">Setup token</FieldLabel>
                            <Input id="verloc-setup-token" type="password" autoComplete="one-time-code" className="font-mono" value={token} onChange={(event) => setToken(event.target.value)} />
                          </Field>
                        </>
                      )}
                      <Field>
                        <FieldLabel htmlFor="verloc-password">{session.setup_required ? 'Choose a password (12+ characters)' : 'Owner password'}</FieldLabel>
                        <Input id="verloc-password" type="password" autoComplete={session.setup_required ? 'new-password' : 'current-password'} placeholder="Enter password" value={password} onChange={(event) => setPassword(event.target.value)} />
                      </Field>
                      {session.setup_required && (
                        <Field>
                          <FieldLabel htmlFor="verloc-password-confirm">Confirm password</FieldLabel>
                          <Input id="verloc-password-confirm" type="password" autoComplete="new-password" placeholder="Repeat password" value={confirmation} onChange={(event) => setConfirmation(event.target.value)} />
                        </Field>
                      )}
                      <Button type="submit" disabled={busy || !password || (session.setup_required && !token)} className="h-9.5 w-full justify-between px-4">
                        <span>{busy ? 'Authenticating…' : session.setup_required ? 'Create owner account' : 'Sign in'}</span>
                        {busy ? <Loader2 className="animate-spin" aria-hidden="true" /> : <ArrowRight aria-hidden="true" />}
                      </Button>
                      <div className="flex items-start gap-2 border-t border-border pt-3.5 text-[11px] leading-relaxed text-edge-500">
                        <LockKeyhole className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                        <p>Sessions use HttpOnly cookies with CSRF protection. Application API keys are scoped separately.</p>
                      </div>
                    </>
                  )}
                </form>
              </CardContent>
            </Card>
          </section>
        </main>
        <footer className="flex flex-wrap justify-between gap-2 border-t border-border px-4 py-3.5 font-mono text-[10.5px] text-edge-500 sm:px-6 md:px-10">
          <span>verloc · gateway control plane</span>
          <span>Self-hosted · SQLite analytics &amp; management</span>
        </footer>
      </div>
    </MicroSlats>
  );
}
