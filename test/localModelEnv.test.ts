import {afterEach, describe, expect, it, vi} from 'vitest';
import {AgentService} from '../src/agentService';

// Local-model calls point the CLI at a third-party endpoint, so nothing inherited from the
// user's shell may hand it a cloud credential or re-route the call to another provider.

const INHERITED = [
	'ANTHROPIC_AUTH_TOKEN',
	'ANTHROPIC_CUSTOM_HEADERS',
	'ANTHROPIC_UNIX_SOCKET',
	'ANTHROPIC_PROFILE',
	'ANTHROPIC_IDENTITY_TOKEN',
	'ANTHROPIC_IDENTITY_TOKEN_FILE',
	'ANTHROPIC_FEDERATION_RULE_ID',
	'CLAUDE_CODE_OAUTH_TOKEN',
	'CLAUDE_CODE_OAUTH_REFRESH_TOKEN',
	'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
	'CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR',
	'CLAUDE_CODE_API_BASE_URL',
	'CLAUDE_CODE_HOST_AUTH_ENV_VAR',
	'CLAUDE_CODE_HOST_CREDS_FILE',
	'CLAUDE_CODE_USE_BEDROCK',
	'CLAUDE_CODE_USE_VERTEX',
	'CLAUDE_CODE_USE_FOUNDRY',
	'CLAUDE_CODE_USE_MANTLE',
	'CLAUDE_CODE_USE_ANTHROPIC_AWS',
	'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
	'CLAUDE_CODE_USE_GATEWAY',
];

type Env = Record<string, string | undefined>;

function buildEnv(modelId?: string): Env {
	const service = new AgentService({localAgentEndpoint: {baseUrl: 'http://localhost:11434'}});
	return (service as unknown as {buildEnv: (m?: string) => Env}).buildEnv(modelId);
}

function inherit(): void {
	for (const key of INHERITED) vi.stubEnv(key, 'inherited');
}

afterEach(() => {
	vi.unstubAllEnvs();
});

describe('AgentService#buildEnv — local-model calls', () => {
	it.each(INHERITED)('removes the inherited %s', key => {
		inherit();
		expect(Object.keys(buildEnv('qwen3'))).not.toContain(key);
	});

	it('tells the CLI to ignore provider and credential variables from settings files', () => {
		expect(buildEnv('qwen3')['CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST']).toBe('1');
	});
});

describe('AgentService#buildEnv — Claude-model calls', () => {
	it.each(['claude-sonnet-5', undefined])('keeps every inherited variable for model %s', modelId => {
		inherit();
		const env = buildEnv(modelId);
		for (const key of INHERITED) expect(env[key]).toBe('inherited');
		expect(env['CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST']).toBeUndefined();
	});
});
