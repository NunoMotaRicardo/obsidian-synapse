import {Menu, Notice, TFile, normalizePath, setIcon} from 'obsidian';
import {autoApproveReadOnlyTools, type SessionConfig} from '../agentService';
import type {Session} from '../agentService';
import type {AgentConfig} from '../types';
import {FolderTreeModal} from '../modals';
import {buildCurrentAgentLine, buildResilienceHint, buildSelfImproveHint, getAdaptiveTimeout} from './sessionConfig';
import {getSynapsePluginConfig} from '../vaultPaths';
import {SEARCH_AGENT_INSTRUCTIONS, SEARCH_AGENT_NAME} from '../starterKit';
import type {ViewContext} from './types';
import {renderMarkdownSafe} from './utils';

/** Read-only file tools for vault search — no write/exec access needed. */
const SEARCH_TOOLS = ['Read', 'Glob', 'Grep'];

/** Tooltips for the mode toggle: what the current mode does, then what clicking switches to. */
const SEARCH_MODE_TOOLTIPS = {
	basic: 'Basic search (current): each search runs on its own and is not saved. ' +
		'Fast, with no agent or model choice. Click to switch to Advanced.',
	advanced: 'Advanced search (current): choose the agent, model, and tools. ' +
		'Searches keep their context and appear in the session list. Click to switch to Basic.',
} as const;

/** Max characters shown for the working-directory folder name before truncating with an ellipsis (#215). */
const CWD_LABEL_MAX_CHARS = 14;

/**
 * Search prompt. The exploration + JSON-output instructions live in the starter **Search** agent
 * (`src/starter/agents/search.agent.md`); when another agent (or none) runs the search they are
 * prepended here so the results stay parseable.
 */
function buildSearchPrompt(query: string, configDir: string, agentCarriesInstructions: boolean): string {
	// The scope line rides in the request (not just the agent file) so vaults with an older
	// installed Search agent still get it — small local models otherwise glob only the top level.
	const request = 'Vault config folder: ' + configDir +
		'\nScope: your working directory and ALL of its subfolders, recursively. Use `**/` in every Glob ' +
		'pattern and let Grep search the whole tree; a top-level-only pass is not a complete search.' +
		'\nQuery: ' + query;
	return agentCarriesInstructions ? request : SEARCH_AGENT_INSTRUCTIONS + '\n\n' + request;
}

/**
 * Pull the JSON result out of a model reply. The reply may be bare JSON, fenced, or preceded by
 * narration from earlier agent turns ("Grep was swamped…") — in that case use the last balanced
 * top-level `[...]` that parses.
 */
function extractJson(content: string): unknown {
	const text = content.trim();
	const fenced = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '').trim();
	try {
		return JSON.parse(fenced);
	} catch { /* fall through to scanning */ }

	let found: unknown;
	let i = text.indexOf('[');
	while (i !== -1) {
		let depth = 0;
		let inStr = false;
		let end = -1;
		for (let j = i; j < text.length; j++) {
			const ch = text[j];
			if (inStr) {
				if (ch === '\\') j++;
				else if (ch === '"') inStr = false;
			} else if (ch === '"') inStr = true;
			else if (ch === '[') depth++;
			else if (ch === ']' && --depth === 0) { end = j; break; }
		}
		if (end === -1) break;
		try {
			const parsed: unknown = JSON.parse(text.slice(i, end + 1));
			if (Array.isArray(parsed) && parsed.every(p => p && typeof p === 'object')) {
				found = parsed;
				i = text.indexOf('[', end + 1);
				continue;
			}
		} catch { /* not JSON; try next bracket */ }
		i = text.indexOf('[', i + 1);
	}
	return found;
}

/** Highlight query terms in result text using .synapse-search-highlight (accent color, no yellow fill). */
function highlightQueryTerms(container: HTMLElement, text: string, query?: string): void {
	if (!query) {
		container.setText(text);
		return;
	}

	const terms = query
		.split(/\s+/)
		.map(t => t.replace(/[^\w-]/g, ''))
		.filter(t => t.length >= 2);

	if (terms.length === 0) {
		container.setText(text);
		return;
	}

	const escaped = terms.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
	const regex = new RegExp(`(${escaped.join('|')})`, 'gi');

	const parts = text.split(regex);

	container.empty();
	for (const part of parts) {
		if (regex.test(part)) {
			container.createEl('mark', {cls: 'synapse-search-highlight', text: part});
		} else if (part) {
			container.appendText(part);
		}
	}
}

/**
 * Search tab controller (composition refactor — formerly prototype injection into
 * `SynapseView`). Owns all
 * search-panel state: the composer/toolbar DOM refs, the selected search
 * agent/model/skills, the search working directory, and the live search sessions.
 * Reaches shared view state (session list, session names, tab switching) through its
 * `ViewContext`.
 *
 * The basic/advanced mode is *not* controller state — it is the persisted
 * `plugin.settings.searchMode`, read via the `searchMode` getter.
 */
export class SearchPanelController {
	// ── Panel state (moved from SynapseView) ─────────────────────
	searchAgent = '';
	searchModel = '';
	searchWorkingDir = '';
	searchEnabledSkills: Set<string> = new Set();
	private searchAgentSelect!: HTMLSelectElement;
	private searchModelSelect!: HTMLSelectElement;
	private searchToolsBtnEl!: HTMLButtonElement;
	private searchCwdBtnEl!: HTMLButtonElement;
	private searchScopeBtn?: HTMLButtonElement;
	private searchStateLineEl?: HTMLElement;
	private searchInputEl!: HTMLTextAreaElement;
	private searchBtnEl!: HTMLButtonElement;
	private searchResultsEl!: HTMLElement;
	private searchModeToggleEl!: HTMLButtonElement;
	private searchAdvancedToolbarEl!: HTMLElement;
	private searchAbortController: AbortController | null = null;
	/** The advanced-mode session (persists across queries to resume context). */
	searchSession: Session | null = null;
	/** The basic-mode cached session (one-shot searches, no ongoing transcript). */
	basicSearchSession: Session | null = null;
	isSearching = false;

	constructor(private view: ViewContext) {}

	/** The persisted search mode — a setting, not controller state. */
	get searchMode(): 'basic' | 'advanced' {
		return this.view.plugin.settings.searchMode;
	}

	getSearchWorkingDirectory(): string {
		const base = this.view.getVaultBasePath();
		if (!this.searchWorkingDir) return base;
		return base + '/' + normalizePath(this.searchWorkingDir);
	}

	/** Build the whole search panel into `parent`. */
	build(parent: HTMLElement): void {
		const wrapper = parent.createDiv({cls: 'synapse-search-wrapper'});

		// Composer container (state line + textarea + unified toolbar)
		const composer = wrapper.createDiv({cls: 'synapse-search-composer'});

		// ── State line: working directory / scope ──
		this.searchStateLineEl = composer.createDiv({cls: 'synapse-state-line synapse-search-state-line'});

		this.searchCwdBtnEl = this.searchStateLineEl.createEl('button', {
			cls: 'synapse-toolbar-btn synapse-cwd-btn',
			attr: {type: 'button'},
		});
		this.searchCwdBtnEl.addEventListener('click', () => this.openSearchScopePicker());

		this.searchScopeBtn = this.searchStateLineEl.createEl('button', {
			cls: 'synapse-toolbar-btn synapse-f-btn synapse-f-btn-scope',
			attr: {title: 'Select search scope', 'aria-label': 'Scope', type: 'button'},
		});
		const scopeIcon = this.searchScopeBtn.createSpan({cls: 'synapse-f-btn-icon'});
		setIcon(scopeIcon, 'folder');
		this.searchScopeBtn.addEventListener('click', () => this.openSearchScopePicker());
		this.updateSearchCwdButton();

		// ── Search input ──
		this.searchInputEl = composer.createEl('textarea', {
			cls: 'synapse-search-input synapse-input',
			attr: {placeholder: 'Describe what you\'re looking for…', rows: '2'},
		});
		this.searchInputEl.addEventListener('keydown', (e) => {
			if (e.key === 'Enter' && !e.shiftKey) {
				e.preventDefault();
				void this.handleSearch();
			}
		});

		// ── Unified toolbar row: mode toggle | [advanced: agent | model | tools] | spacer | search button ──
		const toolbar = composer.createDiv({cls: 'synapse-toolbar synapse-config-toolbar synapse-search-toolbar'});

		// Mode toggle (basic / advanced)
		this.searchModeToggleEl = toolbar.createEl('button', {
			cls: 'synapse-toolbar-btn synapse-search-mode-btn',
			attr: {title: SEARCH_MODE_TOOLTIPS.basic, type: 'button'},
		});
		this.searchModeToggleEl.addEventListener('click', () => this.toggleSearchMode());
		this.updateSearchModeToggle();

		// Advanced controls group — hidden in basic mode
		this.searchAdvancedToolbarEl = toolbar.createDiv({cls: 'synapse-search-advanced-group'});

		const addSep = (): HTMLElement =>
			this.searchAdvancedToolbarEl.createSpan({
				cls: 'synapse-toolbar-sep',
				text: '/',
				attr: {'aria-hidden': 'true'},
			});

		addSep();

		// Agent dropdown
		this.searchAgentSelect = this.searchAdvancedToolbarEl.createEl('select', {
			cls: 'synapse-select synapse-agent-select',
		});
		this.searchAgentSelect.addEventListener('change', () => {
			this.searchAgent = this.searchAgentSelect.value;
			this.searchAgentSelect.toggleClass('is-active', this.searchAgent !== '');
			const agent = this.view.view.agents.find(a => a.name === this.searchAgent);
			this.searchAgentSelect.title = agent ? agent.instructions : '';
			// Auto-select agent's preferred model
			const resolvedModel = this.view.view.configToolbar.resolveModelForAgent(agent, this.searchModel || undefined);
			if (resolvedModel && resolvedModel !== this.searchModel) {
				this.searchModel = resolvedModel;
				this.searchModelSelect.value = resolvedModel;
				this.searchModelSelect.toggleClass('is-active', resolvedModel !== '');
			}
			// Apply agent's tools and skills filter for search
			this.applySearchAgentToolsAndSkills(agent);
			// Persist
			this.view.plugin.settings.searchAgent = this.searchAgent;
			void this.view.plugin.saveSettings();
		});

		addSep();

		// Model dropdown
		this.searchModelSelect = this.searchAdvancedToolbarEl.createEl('select', {
			cls: 'synapse-select synapse-model-select',
		});
		this.searchModelSelect.addEventListener('change', () => {
			this.searchModel = this.searchModelSelect.value;
			this.searchModelSelect.toggleClass('is-active', this.searchModel !== '');
		});

		addSep();

		// Tools button
		this.searchToolsBtnEl = this.searchAdvancedToolbarEl.createEl('button', {
			cls: 'synapse-toolbar-btn synapse-tools-btn',
			attr: {title: 'Tools', type: 'button'},
		});
		this.searchToolsBtnEl.addEventListener('click', (e) => this.openSearchToolsMenu(e));
		this.updateSearchToolsBadge();

		// Apply initial visibility
		this.updateSearchAdvancedVisibility();

		// Spacer to push search button to the right
		toolbar.createDiv({cls: 'synapse-toolbar-spacer'});

		// Search button
		this.searchBtnEl = toolbar.createEl('button', {
			cls: 'clickable-icon synapse-search-btn',
			attr: {title: 'Search', type: 'button'},
		});
		setIcon(this.searchBtnEl, 'search');
		this.searchBtnEl.addEventListener('click', () => void this.handleSearch());

		// ── Results area ──
		this.searchResultsEl = wrapper.createDiv({cls: 'synapse-search-results'});
	}

	/** Open the search tab programmatically with scope set to the given folder. */
	openSearchWithScope(folderPath: string): void {
		this.searchWorkingDir = folderPath;
		this.updateSearchCwdButton();
		this.view.view.switchTab('search');
		this.searchInputEl.focus();
	}

	/** Disconnect both search sessions (view unload / mode switch cleanup). */
	async disconnect(): Promise<void> {
		if (this.isSearching) this.stopRunningSearch();
		if (this.basicSearchSession) {
			try { await this.basicSearchSession.disconnect(); } catch { /* ignore */ }
			this.basicSearchSession = null;
		}
		if (this.searchSession) {
			try { await this.searchSession.disconnect(); } catch { /* ignore */ }
			this.searchSession = null;
		}
	}

	toggleSearchMode(): void {
		const newMode = this.searchMode === 'basic' ? 'advanced' : 'basic';
		this.view.plugin.settings.searchMode = newMode;
		void this.view.plugin.saveSettings();
		this.updateSearchModeToggle();
		this.updateSearchAdvancedVisibility();
		// Disconnect cached basic session when switching modes
		if (newMode === 'advanced' && this.basicSearchSession) {
			void this.basicSearchSession.disconnect().catch(() => {});
			this.basicSearchSession = null;
		}
	}

	updateSearchModeToggle(): void {
		if (!this.searchModeToggleEl) return;
		this.searchModeToggleEl.empty();
		if (this.searchMode === 'basic') {
			this.searchModeToggleEl.setText('Basic');
			this.searchModeToggleEl.title = SEARCH_MODE_TOOLTIPS.basic;
			this.searchModeToggleEl.toggleClass('is-active', false);
		} else {
			this.searchModeToggleEl.setText('Advanced');
			this.searchModeToggleEl.title = SEARCH_MODE_TOOLTIPS.advanced;
			this.searchModeToggleEl.toggleClass('is-active', true);
		}
	}

	updateSearchAdvancedVisibility(): void {
		if (this.searchAdvancedToolbarEl) {
			this.searchAdvancedToolbarEl.toggleClass('is-hidden', this.searchMode !== 'advanced');
		}
	}

	/** Called from `SynapseView.updateConfigUI()` after agents/skills/models reload. */
	updateSearchConfigUI(): void {
		// Built-guard (post-review hardening): `updateConfigUI()` can in principle fire
		// before `build()` ran (e.g. a future caller invoking `loadAllConfigs()` early);
		// the `!`-assigned DOM refs below would throw on such a call.
		if (!this.searchAgentSelect) return;
		// Agents
		this.searchAgentSelect.empty();
		const noAgent = this.searchAgentSelect.createEl('option', {text: 'Agent', attr: {value: ''}});
		noAgent.value = '';
		for (const agent of this.view.view.agents) {
			const opt = this.searchAgentSelect.createEl('option', {text: agent.name});
			opt.value = agent.name;
			opt.title = agent.instructions;
		}

		// Restore saved search agent from settings
		const savedAgent = this.view.plugin.settings.searchAgent;
		if (savedAgent && this.view.view.agents.some(a => a.name === savedAgent)) {
			this.searchAgent = savedAgent;
			this.searchAgentSelect.value = savedAgent;
			const selAgent = this.view.view.agents.find(a => a.name === savedAgent);
			this.searchAgentSelect.title = selAgent ? selAgent.instructions : '';
		}
		this.searchAgentSelect.toggleClass('is-active', this.searchAgent !== '');

		// Auto-select agent's preferred model
		const agentConfig = this.view.view.agents.find(a => a.name === this.searchAgent);
		const resolvedModel = this.view.view.configToolbar.resolveModelForAgent(agentConfig, this.searchModel || undefined);
		if (resolvedModel) {
			this.searchModel = resolvedModel;
		}

		// Models
		this.searchModelSelect.empty();
		const defaultOpt = this.searchModelSelect.createEl('option', {text: 'Default model'});
		defaultOpt.value = '';
		for (const model of this.view.view.models) {
			const opt = this.searchModelSelect.createEl('option', {text: model.name});
			opt.value = model.id;
		}
		if (this.searchModel === '') {
			this.searchModelSelect.value = '';
		} else if (this.searchModel && this.view.view.models.some(m => m.id === this.searchModel)) {
			this.searchModelSelect.value = this.searchModel;
		} else {
			this.searchModel = '';
			this.searchModelSelect.value = '';
		}
		this.searchModelSelect.toggleClass('is-active', this.searchModel !== '');

		// Apply agent's tools and skills filter
		this.applySearchAgentToolsAndSkills(agentConfig);
	}

	applySearchAgentToolsAndSkills(agent?: AgentConfig): void {
		// Skills: undefined = enable all, [] = disable all, [...] = enable listed.
		// This is the agent-declared restriction (AgentConfig.skills), independent
		// from any manual toolbar toggle — all discovered skills are always
		// available unless the selected agent explicitly restricts the set
		// (mirrors applyAgentToolsAndSkills() in configToolbar.ts for chat).
		if (agent?.skills !== undefined) {
			const allowed = new Set(agent.skills);
			this.searchEnabledSkills = new Set(
				this.view.view.skills.filter(s => allowed.has(s.name)).map(s => s.name)
			);
		} else {
			this.searchEnabledSkills = new Set(this.view.view.skills.map(s => s.name));
		}

		this.updateSearchToolsBadge();
	}

	openSearchToolsMenu(e: MouseEvent): void {
		const menu = new Menu();
		menu.addItem(item => item.setTitle('No tools configured').setDisabled(true));
		menu.addSeparator();
		const currentApproval = this.view.plugin.settings.toolApproval;
		menu.addItem(item => {
			item.setTitle('Approval mode');
			const sub: Menu = (item as unknown as {setSubmenu: () => Menu}).setSubmenu();
			sub.addItem(si => {
				si.setTitle('Allow (auto-approve)')
					.setChecked(currentApproval === 'allow')
					.onClick(async () => {
						this.view.plugin.settings.toolApproval = 'allow';
						await this.view.plugin.saveSettings();
						this.updateSearchToolsBadge();
						this.view.view.configToolbar.updateToolsBadge();
					});
			});
			sub.addItem(si => {
				si.setTitle('Ask (require approval)')
					.setChecked(currentApproval === 'ask')
					.onClick(async () => {
						this.view.plugin.settings.toolApproval = 'ask';
						await this.view.plugin.saveSettings();
						this.updateSearchToolsBadge();
						this.view.view.configToolbar.updateToolsBadge();
					});
			});
		});
		menu.showAtMouseEvent(e);
	}

	updateSearchToolsBadge(): void {
		if (!this.searchToolsBtnEl) return;
		const approval = this.view.plugin.settings.toolApproval;
		const label = approval === 'allow' ? 'Allow' : 'Ask';
		this.searchToolsBtnEl.setText(label);
		this.searchToolsBtnEl.toggleClass('is-active', approval === 'allow');
		this.searchToolsBtnEl.setAttribute('title', `Tools (${approval === 'allow' ? 'auto-approve' : 'ask before running'})`);
	}

	openSearchScopePicker(): void {
		new FolderTreeModal(this.view.app, this.searchWorkingDir, (folder) => {
			this.searchWorkingDir = folder.path;
			this.updateSearchCwdButton();
		}).open();
	}

	updateSearchCwdButton(): void {
		if (!this.searchCwdBtnEl) return;
		const vaultName = this.view.app.vault.getName();
		const label = this.searchWorkingDir
			? `Search scope: ${vaultName}/${this.searchWorkingDir}`
			: `Search scope: ${vaultName} (entire vault)`;
		this.searchCwdBtnEl.setAttribute('title', label);
		this.searchScopeBtn?.setAttribute('title', label);
		const hasFolder = Boolean(this.searchWorkingDir && this.searchWorkingDir !== '' && this.searchWorkingDir !== '/');
		this.searchCwdBtnEl.toggleClass('is-active', hasFolder);
		this.searchScopeBtn?.toggleClass('is-active', hasFolder);
		const folderName = this.searchWorkingDir ? (this.searchWorkingDir.split('/').pop() || this.searchWorkingDir) : '';
		const truncated = folderName.length > CWD_LABEL_MAX_CHARS
			? `${folderName.slice(0, CWD_LABEL_MAX_CHARS - 1)}…`
			: folderName;
		this.searchCwdBtnEl.setText(truncated ? truncated : 'Dir');
	}

	/**
	 * Agent that runs a search: the one picked in the toolbar, else the feature/legacy setting,
	 * else the starter **Search** agent when it is installed (undefined = SDK default agent).
	 */
	private resolveSearchAgent(picked = ''): string | undefined {
		const settings = this.view.plugin.settings;
		const searchInstalled = this.view.view.agents.some(a => a.name === SEARCH_AGENT_NAME);
		const configured = picked || settings.featureAgents?.search || settings.searchAgent;
		// The default points at Search even before it is installed — treat that as Auto.
		if (configured === SEARCH_AGENT_NAME && !searchInstalled) return undefined;
		return configured || (searchInstalled ? SEARCH_AGENT_NAME : undefined);
	}

	buildSearchSessionConfig(): SessionConfig {
		// Self-improve detection hint (static body — issue #201) + resilience hint for
		// search sessions. The "Current agent" line moved out of this hint's return value
		// (it's volatile) and is delivered per-turn in the search prompt instead — see
		// `handleAdvancedSearch()`'s `buildCurrentAgentLine()` call.
		const selfImproveBlock = buildSelfImproveHint();
		const resilienceBlock = buildResilienceHint();

		return {
			model: this.searchModel || undefined,
			agent: this.resolveSearchAgent(this.searchAgent),
			permissionMode: this.view.plugin.settings.toolApproval === 'allow' ? 'bypassPermissions' as const : 'default' as const,
			...(this.view.plugin.settings.toolApproval === 'allow' ? {allowDangerouslySkipPermissions: true} : {}),
			cwd: this.getSearchWorkingDirectory(),
			plugins: getSynapsePluginConfig(this.view.app),
			skills: Array.from(this.searchEnabledSkills),
			// Search is read-only: expose only file-exploration tools. Enabled skills
			// remain available (the `skills` option enables the Skill tool itself).
			tools: SEARCH_TOOLS,
			maxTurns: 40,
			// Append to the Claude Code preset — a plain string would replace the
			// default system prompt and the model stops using its tools.
			systemPrompt: {type: 'preset', preset: 'claude_code', append: (resilienceBlock + selfImproveBlock).trim()},
		};
	}

	async handleSearch(): Promise<void> {
		if (this.isSearching) {
			// Cancel in-progress search
			this.stopRunningSearch();
			const session = this.searchMode === 'basic' ? this.basicSearchSession : this.searchSession;
			if (session) {
				try { await session.abort(); } catch { /* ignore */ }
			}
			if (this.searchMode === 'advanced' && this.searchSession) {
				try { await this.searchSession.disconnect(); } catch { /* ignore */ }
				this.searchSession = null;
			}
			return;
		}

		const query = this.searchInputEl.value.trim();
		if (!query) return;

		if (!this.view.plugin.agentService) {
			new Notice('Synapse is not configured.');
			return;
		}

		this.isSearching = true;
		const abort = new AbortController();
		this.searchAbortController = abort;
		this.updateSearchButton();
		this.searchResultsEl.empty();
		const loadingEl = this.searchResultsEl.createDiv({cls: 'synapse-search-loading'});
		loadingEl.createSpan({cls: 'synapse-search-loading-text', text: 'Searching vault…'});
		loadingEl.createSpan({cls: 'synapse-search-loading-bar'});

		try {
			if (this.searchMode === 'basic') {
				await this.handleBasicSearch(query, abort);
			} else {
				await this.handleAdvancedSearch(query, abort);
			}
		} catch (e) {
			if (!abort.signal.aborted) {
				this.searchResultsEl.empty();
				this.searchResultsEl.createDiv({cls: 'synapse-search-empty', text: `Search failed: ${String(e)}`});
			}
		} finally {
			// A cancelled run can settle after a newer one has started.
			if (this.searchAbortController === abort) {
				this.isSearching = false;
				this.searchAbortController = null;
				this.updateSearchButton();
			}
		}
	}

	/** Abort the running search and drop its loading indicator. */
	private stopRunningSearch(): void {
		this.searchAbortController?.abort();
		this.searchAbortController = null;
		this.isSearching = false;
		this.searchResultsEl.empty();
		this.updateSearchButton();
	}

	private async handleBasicSearch(query: string, abort: AbortController): Promise<void> {
		const agent = this.resolveSearchAgent();
		const searchPrompt = buildSearchPrompt(query, this.view.app.vault.configDir, agent === SEARCH_AGENT_NAME);

		const timeoutMs = getAdaptiveTimeout(this.view.app, this.getSearchWorkingDirectory(), this.view.plugin.settings.providerRequestTimeout);

		// Read-only file tools + enough turns to actually explore the vault.
		// (tools: [] with maxTurns: 1 made every search fail with
		// "Reached maximum number of turns (1)".)
		// `app` + `autoApproveReadOnlyTools` (#167) makes this reachable on a local model too —
		// see the doc comment on `autoApproveReadOnlyTools` in `agentService.ts` for why an
		// always-allow handler is safe here specifically (tools is restricted to SEARCH_TOOLS).
		const {content} = await this.view.plugin.agentService!.inlineChat({
			prompt: searchPrompt,
			agent,
			cwd: this.getSearchWorkingDirectory(),
			permissionMode: 'default',
			tools: SEARCH_TOOLS,
			maxTurns: 20,
			timeoutMs,
			app: this.view.app,
			canUseTool: autoApproveReadOnlyTools,
			abortController: abort,
			surface: 'search',
		});
		if (abort.signal.aborted) return;
		this.renderSearchResults(content || '', query);
	}

	private async handleAdvancedSearch(query: string, abort: AbortController): Promise<void> {
		const sessionConfig = this.buildSearchSessionConfig();
		// Current agent moved out of the (session-stable) self-improve hint in
		// `buildSearchSessionConfig()` — deliver it per-turn in the prompt instead (issue #201).
		const searchPrompt = buildSearchPrompt(query, this.view.app.vault.configDir, sessionConfig.agent === SEARCH_AGENT_NAME) + buildCurrentAgentLine(this.searchAgent || 'Auto');

		const timeoutMs = getAdaptiveTimeout(this.view.app, this.getSearchWorkingDirectory(), this.view.plugin.settings.providerRequestTimeout);

		// `app` + `autoApproveReadOnlyTools` (#167) — see the doc comment on
		// `autoApproveReadOnlyTools` in `agentService.ts`. Safe here because
		// `buildSearchSessionConfig()` always sets `tools: SEARCH_TOOLS` (read-only).
		const {content, sessionId} = await this.view.plugin.agentService!.inlineChat({
			prompt: searchPrompt,
			...sessionConfig,
			timeoutMs,
			app: this.view.app,
			canUseTool: autoApproveReadOnlyTools,
			abortController: abort,
			surface: 'search',
		});

		// Name the session (skip if the query never got an id, e.g. aborted)
		if (!sessionId) {
			if (!abort.signal.aborted) this.renderSearchResults(content || '', query);
			return;
		}
		const agentLabel = this.searchAgent || 'Search';
		const truncated = query.length > 40 ? query.slice(0, 40) + '...' : query;
		this.view.view.sessionNames[sessionId] = `[search] ${agentLabel}: ${truncated}`;
		this.view.view.saveSessionNames();

		// Add to session list
		if (!this.view.view.sessionList.some(s => s.sessionId === sessionId)) {
			const now = new Date();
			this.view.view.sessionList.unshift({
				sessionId,
				summary: '',
				lastModified: now.getTime(),
			});
		}
		this.view.view.sidebar.renderSessionList();

		if (!abort.signal.aborted) this.renderSearchResults(content || '', query);
	}

	renderSearchResults(content: string, query?: string): void {
		this.searchResultsEl.empty();

		// Try to parse JSON array from the response
		let results: Array<{file?: string; path?: string; folder: string; reason: string}> = [];
		try {
			const parsed = extractJson(content);
			if (parsed === undefined) throw new Error('no JSON found');
			// Handle both single object and array responses
			results = (Array.isArray(parsed) ? parsed : [parsed]) as typeof results;
		} catch {
			// Not JSON — the model answered in prose (common for question-style queries).
			// Render it as Markdown rather than dumping raw text in the faint empty-state style.
			if (!content.trim()) {
				this.searchResultsEl.createDiv({cls: 'synapse-search-empty', text: 'No results found'});
				return;
			}
			const answerEl = this.searchResultsEl.createDiv({cls: 'synapse-search-answer markdown-rendered'});
			void renderMarkdownSafe(this.view.app, content, answerEl, this.view.view);
			return;
		}

		if (!Array.isArray(results) || results.length === 0) {
			this.searchResultsEl.createDiv({cls: 'synapse-search-empty', text: 'No results found'});
			return;
		}

		for (const result of results) {
			const item = this.searchResultsEl.createDiv({cls: 'synapse-search-result'});

			const fileRow = item.createDiv({cls: 'synapse-search-result-file'});
			const fileIcon = fileRow.createSpan({cls: 'synapse-search-result-icon'});
			setIcon(fileIcon, 'file-text');
			const filePath = (result.file || result.path || '').replace(/^\/+/, '');
			const fileName = filePath.split('/').pop() || filePath || 'Unknown';
			const fileLink = fileRow.createEl('button', {cls: 'synapse-search-result-name', text: fileName, attr: {type: 'button'}});

			fileLink.addEventListener('click', () => {
				if (!filePath) return;
				const resolved = this.view.app.vault.getAbstractFileByPath(filePath)
					?? (result.folder ? this.view.app.vault.getAbstractFileByPath(result.folder + '/' + filePath) : null);
				if (resolved instanceof TFile) {
					void this.view.app.workspace.openLinkText(resolved.path, '', false);
				} else {
					// Fallback: let Obsidian try to resolve the link
					void this.view.app.workspace.openLinkText(filePath, '', false);
				}
			});

			if (result.folder) {
				fileRow.createSpan({cls: 'synapse-search-result-folder', text: result.folder});
			}

			if (result.reason) {
				const reasonEl = item.createDiv({cls: 'synapse-search-result-reason'});
				highlightQueryTerms(reasonEl, result.reason, query);
			}
		}
	}

	updateSearchButton(): void {
		this.searchBtnEl.empty();
		if (this.isSearching) {
			setIcon(this.searchBtnEl, 'square');
			this.searchBtnEl.title = 'Cancel search';
			this.searchBtnEl.addClass('is-searching');
		} else {
			setIcon(this.searchBtnEl, 'search');
			this.searchBtnEl.title = 'Search';
			this.searchBtnEl.removeClass('is-searching');
		}
	}
}