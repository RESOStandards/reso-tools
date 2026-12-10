/**
 * The CLI's credential chokepoints in a command the signed-in shell started: the person who signed in is the only RESO
 * credential. The credentials file, CERT_API_TOKEN and client credentials are not used, the session's token goes only to
 * the Cert API it was issued by, and the cloud pre-flight accepts the shell. The shell itself is a stand-in here (its own
 * channel is tested in signed-in-shell.test.ts). Tokens are synthetic.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const shell = vi.hoisted(() => ({ origin: undefined as string | undefined, asked: [] as string[] }));

vi.mock('../../src/cli/signed-in-shell.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/cli/signed-in-shell.js')>();
  const requestShellToken = async (kind: string): Promise<string> => {
    shell.asked.push(kind);
    return `SENTINEL-shell-${kind}`;
  };
  return {
    ...actual,
    signedInShellOrigin: () => shell.origin,
    requestShellToken,
    shellAuthorization: async (kind: string) => `Bearer ${await requestShellToken(kind)}`
  };
});

const { mintOAuth2ClientCredentialsToken } = await import('../../src/cli/auth.js');
const { resolveCertApiAuthorization, resolveCertApiOrigin } = await import('../../src/cli/cert-api-credential.js');
const { cloudRunPrerequisite, hasCloudCredentials } = await import('../../src/cli/cloud-command.js');
const { runAsk } = await import('../../src/cli/ask-command.js');

const SIGNED_IN_AT = 'https://cert-api.example.org';
const FILE = {
  TOKEN_URI: `${SIGNED_IN_AT}/api/v1/oauth/token`,
  CLIENT_ID: 'file-client',
  CLIENT_SECRET: 'SENTINEL-file-secret',
  CERT_API_TOKEN: 'SENTINEL-env-bearer'
};

afterEach(() => {
  shell.origin = undefined;
  shell.asked = [];
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('in a command the signed-in shell started', () => {
  it('authorizes to the Cert API with the session, never the file or CERT_API_TOKEN', async () => {
    shell.origin = SIGNED_IN_AT;
    const exchange = vi.fn();
    await expect(resolveCertApiAuthorization({ env: FILE, origin: SIGNED_IN_AT, exchange })).resolves.toBe(
      'Bearer SENTINEL-shell-cert-api'
    );
    expect(exchange).not.toHaveBeenCalled();
    expect(shell.asked).toEqual(['cert-api']);
  });

  it('sends the session to no other Cert API', async () => {
    shell.origin = SIGNED_IN_AT;
    await expect(resolveCertApiAuthorization({ env: FILE, origin: 'https://cert-api.elsewhere.org' })).rejects.toThrow(
      'You are signed in at https://cert-api.example.org, and your sign-in is only sent there, so nothing was sent to https://cert-api.elsewhere.org.'
    );
    expect(shell.asked).toEqual([]);
  });

  it('takes the Cert API from the sign-in, and accepts a --url only when it names the same origin', () => {
    shell.origin = SIGNED_IN_AT;
    expect(resolveCertApiOrigin({ env: { TOKEN_URI: 'https://other.example.org/api/v1/oauth/token' } })).toBe(SIGNED_IN_AT);
    expect(resolveCertApiOrigin({ url: 'cert-api.example.org', env: {} })).toBe(SIGNED_IN_AT);
    expect(() => resolveCertApiOrigin({ url: 'https://cert-api.elsewhere.org', env: {} })).toThrow(
      'nothing was sent to https://cert-api.elsewhere.org'
    );
  });

  it('mints the services token from the session, without reading the file or making a request', async () => {
    shell.origin = SIGNED_IN_AT;
    for (const [name, value] of Object.entries(FILE)) vi.stubEnv(name, value);
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await expect(mintOAuth2ClientCredentialsToken()).resolves.toBe('SENTINEL-shell-services');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('asks the Assistant with the session even when CERT_API_TOKEN is set', async () => {
    shell.origin = SIGNED_IN_AT;
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(JSON.stringify({ answer: 'An answer.', citations: [], sectionReviews: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
    );
    await runAsk({
      question: 'What is a lockbox?',
      origin: 'https://assistant.example.org',
      env: { CERT_API_TOKEN: 'SENTINEL-env-bearer' },
      fetch
    });
    const headers = new Headers(fetch.mock.calls[0]?.[1]?.headers);
    expect(headers.get('Authorization')).toBe('Bearer SENTINEL-shell-cert-api');
  });

  it('passes the cloud pre-flight with no credentials file', () => {
    shell.origin = SIGNED_IN_AT;
    expect(hasCloudCredentials({})).toBe(true);
    expect(cloudRunPrerequisite({ RESO_SERVICES_URL: 'https://services.reso.org' })).toBeUndefined();
  });
});

describe('outside the shell, nothing changes', () => {
  it('still reads CERT_API_TOKEN and still needs credentials for the cloud', async () => {
    await expect(resolveCertApiAuthorization({ env: FILE, origin: SIGNED_IN_AT })).resolves.toBe('Bearer SENTINEL-env-bearer');
    expect(hasCloudCredentials({})).toBe(false);
    expect(shell.asked).toEqual([]);
  });

  it('still refuses a --url with a path', () => {
    expect(() => resolveCertApiOrigin({ url: 'https://cert-api.example.org/api/v1', env: {} })).toThrow(
      '--url must be the Cert API origin'
    );
  });
});
