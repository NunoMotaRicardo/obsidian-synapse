import {describe, expect, it} from 'vitest';
import {AgentService, FALLBACK_CLAUDE_MODELS, matchModelTiers} from '../src/agentService';
import type {ModelInfo} from '../src/agentService';

// The Default row's id is '', which is a substring of every name: it must not swallow names
// that belong to another row, or to none.

const DEFAULT_ROW: ModelInfo = {id: '', name: 'Default'};
const CATALOGUE: ModelInfo[] = [DEFAULT_ROW, {id: 'sonnet', name: 'Sonnet'}, {id: 'opus', name: 'Opus'}];

function withSdkModels(service: AgentService, models: ModelInfo[]): AgentService {
	(service as unknown as {sdkModels: ModelInfo[]}).sdkModels = models;
	return service;
}

describe('matchModelTiers — empty-id row', () => {
	it('reaches the keyword tier instead of returning the Default row', () => {
		expect(matchModelTiers('my-opus-build', [DEFAULT_ROW, {id: 'opus[1m]', name: 'Opus'}])?.id).toBe('opus[1m]');
	});

	it('returns undefined for a name nothing serves', () => {
		expect(matchModelTiers('gpt-4o', CATALOGUE)).toBeUndefined();
	});

	it('still matches the Default row by its name', () => {
		expect(matchModelTiers('default', CATALOGUE)?.id).toBe('');
	});
});

describe('AgentService#resolveValidModel — unmatched names', () => {
	it('returns undefined for an unknown name once models are fetched', () => {
		const service = withSdkModels(new AgentService(), CATALOGUE);
		expect(service.resolveValidModel('gpt-4o')).toBeUndefined();
	});

	it.each(['claude-sonnet-5', 'sonnet', 'opus[1m]'])('passes %s through before models are fetched', id => {
		expect(new AgentService().resolveValidModel(id)).toBe(id);
	});

	it('drops a non-Claude name before models are fetched', () => {
		expect(FALLBACK_CLAUDE_MODELS).toHaveLength(1);
		expect(new AgentService().resolveValidModel('gpt-4o')).toBeUndefined();
	});

	it('never resolves a Claude id to a local endpoint model by keyword', () => {
		const service = withSdkModels(new AgentService({localAgentEndpoint: {baseUrl: 'http://localhost:11434'}}), [DEFAULT_ROW]);
		service.setCustomModels([{id: 'local-opus-distill', name: 'local-opus-distill'}]);
		expect(service.resolveValidModel('claude-opus-4-1')).toBeUndefined();
	});
});
