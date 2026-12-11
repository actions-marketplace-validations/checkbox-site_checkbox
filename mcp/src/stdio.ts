// Local stdio MCP server (`checkbox-mcp`) for clients without remote MCP support, or for teams that prefer a local
// process. Reads CHECKBOX_API_KEY (or CHECKBOX_SECRET_KEY, from the environment or the project's .env.local / .env, which
// `checkbox init` and this server's device login write) and calls
// the API over HTTPS — through @checkbox-site/node when it provides a client, else with the built-in fetch client.
// Without a key it starts with setup_checkbox and the keyless check tools (batch 5), and switches to the issued key once the human approves.
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CheckboxApiError, createHttpApi, DEFAULT_API_BASE, fromSdkClient, type CheckboxApi } from './api.ts';
import { keyContextFromPrefix, type KeyContext } from './permissions.ts';
import { createCheckboxMcpServer, DEFAULT_MCP_URL, SERVER_VERSION } from './server.ts';
import { readSavedKey, saveKeysToProject } from './key-file.ts';

export interface StdioOptions {
  env?: NodeJS.ProcessEnv;
  argv?: string[];
  fetch?: typeof fetch;
  /** Diagnostics go to stderr (stdout is the protocol). */
  log?: (line: string) => void;
  /** The project folder the device login saves its keys in (default: the process's working folder). */
  cwd?: string;
}

export interface ResolvedConfig {
  apiKey?: string;
  apiBase: string;
  readOnly: boolean;
}

export function resolveConfig(env: NodeJS.ProcessEnv, argv: string[]): ResolvedConfig {
  const flag = (name: string) => {
    const i = argv.indexOf(name);
    if (i >= 0) return argv[i + 1];
    const eq = argv.find((a) => a.startsWith(`${name}=`));
    return eq?.slice(name.length + 1);
  };
  const apiKey = (flag('--api-key') ?? env.CHECKBOX_API_KEY ?? env.CHECKBOX_SECRET_KEY ?? '').trim() || undefined;
  // Round-4 pilot (sveltekit): CHECKBOX_API_BASE=http://host/v1 requested /v1/v1/…; accept it with or without /v1.
  const apiBase = (flag('--api-base') ?? env.CHECKBOX_API_BASE ?? DEFAULT_API_BASE).replace(/\/+$/, '').replace(/\/v1$/i, '');
  const readOnly = argv.includes('--read-only') || /^(1|true|yes)$/i.test(env.CHECKBOX_MCP_READ_ONLY ?? '');
  return { ...(apiKey ? { apiKey } : {}), apiBase, readOnly };
}

/** Builds the API client: the Node SDK when it exposes a generic request method, else fetch. */
export async function buildApi(cfg: { apiKey?: string; apiBase: string }, f?: typeof fetch): Promise<CheckboxApi> {
  const http = () => createHttpApi({ ...(cfg.apiKey ? { apiKey: cfg.apiKey } : {}), apiBase: cfg.apiBase, userAgent: `checkbox-mcp/${SERVER_VERSION}`, ...(f ? { fetch: f } : {}) });
  if (!cfg.apiKey || f) return http();
  try {
    const sdk = (await import('@checkbox-site/node')) as Record<string, unknown>;
    const Ctor = (sdk.Checkbox ?? sdk.default) as (new (key: string, opts?: Record<string, unknown>) => unknown) | undefined;
    if (typeof Ctor === 'function') {
      const client = new Ctor(cfg.apiKey, { apiBase: cfg.apiBase, baseUrl: cfg.apiBase, appInfo: { name: 'checkbox-mcp', version: SERVER_VERSION } });
      const adapted = fromSdkClient(client, { hasKey: true, apiBase: cfg.apiBase });
      if (adapted) return adapted;
    }
  } catch {
    // SDK not built / not linked: fall through to fetch.
  }
  return http();
}

/** Confirms the key and learns its mode / permissions (retrieveAccount). Falls back to the key prefix. */
export async function describeKey(api: CheckboxApi, apiKey: string | undefined, readOnly: boolean): Promise<KeyContext> {
  const base = keyContextFromPrefix(apiKey, readOnly);
  if (!apiKey) return base;
  try {
    const account = await api.request<{ livemode: boolean; key?: { type: 'secret' | 'restricted'; role: 'admin' | 'member' | 'viewer'; scopes: Record<string, string> | null } }>('GET', '/v1/account');
    return {
      authenticated: true,
      mode: account.livemode ? 'live' : 'test',
      ...(account.key ? { kind: account.key.type, role: account.key.role, scopes: account.key.scopes } : {}),
      readOnly,
    };
  } catch (err) {
    if (err instanceof CheckboxApiError && err.type === 'authentication_error') throw err;
    return base; // restricted key without account:read, or the API is unreachable right now
  }
}

/**
 * The key this server starts with: the configured one (flag / env), else the one an earlier device login saved in this
 * project. Round 29 (pilot 28 item 18): a rejected configured key falls back to the project's saved key before the
 * server starts without a key (which sends the agent to device login).
 */
export async function startupKey(cfg: ResolvedConfig, cwd: string, log: (line: string) => void, f?: typeof fetch): Promise<{ api: CheckboxApi; key: KeyContext }> {
  // Round 25 (pilot 24 item 12): a key an earlier device login saved in this folder (never shown in the transcript).
  if (!cfg.apiKey) {
    const saved = readSavedKey(cwd);
    if (saved) cfg.apiKey = saved;
  }
  let api = await buildApi(cfg, f);
  let key: KeyContext;
  try {
    key = await describeKey(api, cfg.apiKey, cfg.readOnly);
  } catch (err) {
    // Round 29 (pilot 28 item 18): a rejected configured key falls back to the key saved in this project before any
    // device login.
    const saved = readSavedKey(cwd);
    let adopted: KeyContext | undefined;
    if (saved && saved !== cfg.apiKey) {
      try {
        const savedApi = await buildApi({ ...cfg, apiKey: saved }, f);
        adopted = await describeKey(savedApi, saved, cfg.readOnly);
        api = savedApi;
        cfg.apiKey = saved;
        log(`checkbox-mcp: the configured API key was rejected (${(err as Error).message}); using the key saved in this project instead.`);
      } catch {
        adopted = undefined;
      }
    }
    if (adopted) key = adopted;
    else {
      log(`checkbox-mcp: the API key was rejected (${(err as Error).message}). Starting without a key: use setup_checkbox to get a new one.`);
      key = keyContextFromPrefix(undefined, cfg.readOnly);
    }
  }
  return { api, key };
}

/** Round 27 (pilot 26 item 22): the stderr note when --read-only is on but the key itself can still write. */
export function readOnlyNote(readOnly: boolean, key: KeyContext): string | null {
  if (!readOnly || !key.authenticated || key.kind !== 'secret' || key.role === 'viewer') return null;
  return 'checkbox-mcp: --read-only hides the write tools in this server, but it is not a security boundary: this key can still write through the API. To limit the key itself, create a read-only key (ckr_…) in the Checkbox dashboard (Agent & API) and use it instead.';
}

/**
 * The stderr line at startup. Synthetic-agent round 3 (N5): without a key it said "setup_checkbox only" while
 * get_notice_schedule also worked (0.4.16): it names the tools the server actually exposes.
 */
export function startupBanner(version: string, key: Pick<KeyContext, 'authenticated' | 'mode'>, tools: readonly string[], apiBase: string): string {
  return `checkbox-mcp ${version}: ${key.authenticated ? `${key.mode} mode, ${tools.length} tools` : `no API key — keyless tools only: ${tools.join(', ')}`} (${apiBase})`;
}

export async function runStdio(opts: StdioOptions = {}): Promise<void> {
  const env = opts.env ?? process.env;
  const argv = opts.argv ?? process.argv.slice(2);
  const log = opts.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  if (argv.includes('--help') || argv.includes('-h')) {
    log(
      [
        'checkbox-mcp — Checkbox MCP server over stdio',
        '',
        'Environment: CHECKBOX_API_KEY (or CHECKBOX_SECRET_KEY) = ck_test_… / ck_live_… / ckr_… (restricted); CHECKBOX_API_BASE (default https://app.checkbox.site)',
        'Flags: --api-key <key>  --api-base <url>  --read-only (hide every write tool; not a security boundary: the key keeps its permissions, so use a read-only ckr_ key to limit what it can do)',
        'Without a key, only setup_checkbox is available: it returns an approval link for the human and adopts the issued key.',
      ].join('\n'),
    );
    return;
  }
  const cfg = resolveConfig(env, argv);
  const cwd = opts.cwd ?? process.cwd();
  const { api, key } = await startupKey(cfg, cwd, log, opts.fetch);
  // Round 27 (pilot 26 item 22, security-reviewer): --read-only only hides tools in this server. Say so when the key can
  // still write, so nobody mistakes it for a limit on the key.
  const note = readOnlyNote(cfg.readOnly, key);
  if (note) log(note);
  const mcp = createCheckboxMcpServer({
    api: key.authenticated ? api : await buildApi({ apiBase: cfg.apiBase }, opts.fetch),
    key,
    transport: 'stdio',
    mcpUrl: DEFAULT_MCP_URL,
    adoptKeys: async (keys) => {
      const nextApi = await buildApi({ apiKey: keys.secret_key, apiBase: cfg.apiBase }, opts.fetch);
      return { api: nextApi, key: await describeKey(nextApi, keys.secret_key, cfg.readOnly) };
    },
    saveKeys: async (keys) => saveKeysToProject(cwd, keys),
  });
  await mcp.server.connect(new StdioServerTransport());
  log(startupBanner(SERVER_VERSION, key, mcp.visibleTools(), cfg.apiBase));
}
