/**
 * Vault path derivation — a small, dependency-free module giving every
 * caller a single source of truth for the vault's on-disk base path, the
 * `_synapse/` customization folder, and the SDK plugin config that points
 * at it.
 *
 * Extracted here (rather than duplicated) because `getVaultBasePath()`'s
 * `basePath` cast and the `_synapse/`-plugin-config object shape were each
 * independently copy-pasted across several call sites
 * (`bots/telegramBot.ts`, `editor/editorMenu.ts`,
 * `synapseView.ts`, `view/searchPanel.ts`) — see
 * issue #153. Model: the now-removed `src/budget.ts` (#74's extraction for
 * the same reason, one level down; deleted as dead code in #221 once its
 * only consumer, `batchLoopExecutor.ts`, was removed).
 */

import type {App} from 'obsidian';
import {nodeRequire} from './nodeRequire';

/**
 * Hardcoded vault folder for Synapse customization artifacts (agents,
 * skills, `.mcp.json`). Canonical definition — every
 * other module imports it from here. `settings.ts` re-exports it (rather
 * than importing it under a new name) so `configWriter.ts`'s existing
 * `import {SYNAPSE_FOLDER} from './settings'` keeps working unmodified.
 */
export const SYNAPSE_FOLDER = '_synapse';

/**
 * SDK plugin config pointing at the vault's `_synapse/` folder, in the
 * shape `agentService.ts`'s `SdkPluginConfig` expects. Defined locally
 * (rather than importing `SdkPluginConfig` from `agentService.ts`) to keep
 * this module free of internal imports — see `specs/vault-paths.md`
 * for the import-cycle check this avoids. Structurally assignable to
 * `SdkPluginConfig[]` (a strict subset: no `skipMcpDiscovery`).
 */
export interface LocalPluginConfig {
	type: 'local';
	path: string;
}

/**
 * Absolute on-disk path to the vault's root folder.
 *
 * Obsidian only exposes this on filesystem-backed adapters (desktop app);
 * Synapse is desktop-only (see `CLAUDE.md`), so every existing call site
 * already assumed this is always present via an unchecked cast. This keeps
 * that assumption — the return type is a plain `string`, never `null` —
 * but throws a clear, `[synapse]`-prefixed error instead of silently
 * returning `undefined` (which previously surfaced downstream as a
 * cryptic `Cannot read properties of undefined` from the first
 * `.replace()`/string-concat call on the result).
 */
export function getVaultBasePath(app: App): string {
	const basePath = (app.vault.adapter as unknown as {basePath?: string}).basePath;
	if (!basePath) {
		throw new Error('[synapse] Vault adapter has no filesystem base path (Synapse requires the desktop app).');
	}
	return basePath;
}

/**
 * SDK `plugins` config for local-plugin discovery of the vault's
 * `_synapse/` folder (agents, skills, `.mcp.json`) — the shape every
 * `inlineChat()`/`Session` call site building its own `SessionConfig`
 * needs for the `plugins` field.
 */
export function getSynapsePluginConfig(app: App): LocalPluginConfig[] {
	const normalizedBase = getVaultBasePath(app).replace(/\\/g, '/');
	return [{type: 'local', path: `${normalizedBase}/${SYNAPSE_FOLDER}/`}];
}

/** Obsidian plugin id (`manifest.json`), i.e. the plugin's folder name under `<configDir>/plugins/`. */
export const SYNAPSE_PLUGIN_ID = 'claude-synapse';

/**
 * Legacy vault-relative location of the settings layer. Before it moved into the plugin folder
 * (so it stays per device and out of the synced, user-visible `_synapse/` folder), the file lived
 * here. Only the one-time migration reads it — see `migrateVaultSettingsToPluginFolder()`.
 */
export const LEGACY_VAULT_SETTINGS_PATH = `${SYNAPSE_FOLDER}/settings.json`;

/**
 * Vault-relative path of the per-device settings layer: `<configDir>/plugins/claude-synapse/settings.json`.
 * It lives under the vault's config folder (`Vault.configDir`, never hardcoded), which Obsidian's
 * vault index skips — so it is read and written through the adapter, not the `Vault` file API.
 */
export function getSynapseSettingsVaultPath(app: App): string {
	return `${app.vault.configDir}/plugins/${SYNAPSE_PLUGIN_ID}/settings.json`;
}

/** Absolute path of the run ledger, in the plugin's own folder next to `data.json`. */
export function getRunLedgerPath(app: App): string {
	const normalizedBase = getVaultBasePath(app).replace(/\\/g, '/');
	return `${normalizedBase}/${app.vault.configDir}/plugins/${SYNAPSE_PLUGIN_ID}/run-ledger.jsonl`;
}

/**
 * Absolute on-disk path to the plugin's settings layer (issue #194), the file
 * `AgentService.loadVaultSettings()` reads. Purely path derivation: this does not check whether
 * the file exists, nor read it — see `AgentService`'s vault-settings-layer merge in
 * `agentService.ts` for that (kept out of this dependency-free module, which must stay free of
 * `node:fs`/internal imports).
 */
export function getSynapseSettingsPath(app: App): string {
	const normalizedBase = getVaultBasePath(app).replace(/\\/g, '/');
	return `${normalizedBase}/${getSynapseSettingsVaultPath(app)}`;
}

/**
 * Path-boundary-aware containment check: is `target` equal to or nested inside `base`?
 * Unlike a raw string `startsWith`, this won't false-positive on sibling paths that
 * merely share a string prefix (e.g. base `C:/vault` vs target `C:/vault-backup/x`).
 *
 * Uses `path.relative()` and checks the result is neither empty/absolute nor a `..`
 * escape — the standard "is target inside base" pattern. Falls back to a normalized
 * string-equality/prefix check (with an explicit separator boundary) if Node's `path`
 * module isn't available.
 */
export function isPathInside(target: string, base: string): boolean {
	const path = nodeRequire?.('node:path') as typeof import('node:path') | undefined;
	if (path) {
		const rel = path.relative(base, target);
		return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
	}
	// Fallback: normalize slashes/case and require a path-separator boundary.
	const normalizedTarget = target.replace(/\\/g, '/').toLowerCase();
	const normalizedBase = base.replace(/\\/g, '/').toLowerCase().replace(/\/$/, '');
	return normalizedTarget === normalizedBase || normalizedTarget.startsWith(normalizedBase + '/');
}
