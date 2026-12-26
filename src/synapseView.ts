import {
	ItemView,
	WorkspaceLeaf,
	Notice,
	TFile,
	normalizePath,
	Component,
} from 'obsidian';
import SynapsePlugin, {SYNAPSE_ICON_ID} from './main';
import type {
	SessionConfig,
	ModelInfo,
	ReasoningEffort,
	SessionEvent,
	SessionEvents,
	Session,
	SlashCommand,
	AgentInfo,
	SDKControlGetContextUsageResponse,
} from './agentService';
import {extractAllowRuleStrings, buildInMemoryPermissionSettings, PLAN_TRACKING_TOOLS, upsertSessionCostBaseline} from './agentService';
import {TaskPlanTracker} from './taskPlanTracker';
import type {AgentConfig, SkillInfo, ChatMessage, ChatAttachment, ConversationContext, SelectionInfo} from './types';
import type {ViewContext} from './view/types';
import {SearchPanelController} from './view/searchPanel';
import {ConfigToolbarController} from './view/configToolbar';
import {ChatRendererController} from './view/chatRenderer';
import {InputAreaController} from './view/inputArea';
import {SessionSidebarController} from './view/sessionSidebar';
import {scanAgents, scanSkills, persistToolApprovalRules} from './configWriter';
import {SYNAPSE_FOLDER, getVaultBasePath, getSynapsePluginConfig} from './vaultPaths';
import {debugTrace} from './debug';
import {ToolApprovalModal} from './modals/toolApprovalModal';
import {AskUserQuestionModal} from './modals/askUserQuestionModal';
// UserInputModal removed — Agent SDK handles user input via hooks
import {ElicitationModal} from './modals/elicitationModal';
import type {BackgroundSession} from './view/backgroundSession';

import {exceededLimitReason, newRunCounters, type RunCounters} from './view/runLimits';
import {buildSourceFilter, buildSourceInventory} from './view/sourceFilter';
import {buildPrompt, cleanupAttachmentTempFiles, computeAdditionalDirectories, materializeBlobAttachments, buildSelfImproveHint, buildTurnContextBlock, buildResilienceHint, resolveNoteImageEmbeds, isSlashCommandInput, parseModelCommand, formatModelStatus, resolveModelCommandArg, upsertSessionContext, resolveSavedSelection} from './view/sessionConfig';
import {friendlyEndpointAuthError, friendlyWriteToolError, stripErrorPrefix} from './toolErrors';
import {stripSessionTypePrefix} from './view/utils';

export const SYNAPSE_VIEW_TYPE = 'synapse-view';
/** Frozen sentinel — when earlyEventBuffer points here, onEvent stops buffering. */
const EMPTY_EVENT_BUFFER: readonly SessionEvent[] = Object.freeze([]);

/**
 * Register an inline session in the SynapseView session list — the shared free-function
 * registrar used by the editor's one-shot actions (`editorMenu.ts`).
 * Stores the session name with an `[inline]` prefix so the sidebar filter can distinguish
 * inline sessions from chat sessions, persists it into `plugin.settings.sessionNames`, then
 * hands off to the view's own `SynapseView#registerInlineSession` method (the view-side entry
 * that updates the live sidebar session list and re-renders it), when one is open.
 */
export function registerInlineSession(plugin: SynapsePlugin, sessionId: string, description: string): void {
	if (!sessionId) return; // no id (e.g. aborted query) — don't create a junk entry
	plugin.settings.sessionNames ??= {};
	plugin.settings.sessionNames[sessionId] = `[inline] ${description}`;
	void plugin.saveSettings();

	const leaves = plugin.app.workspace.getLeavesOfType(SYNAPSE_VIEW_TYPE);
	if (leaves.length > 0 && leaves[0]) {
		const view = leaves[0].view as SynapseView;
		if (typeof view.registerInlineSession === 'function') {
			view.registerInlineSession(sessionId, description);
		}
	}
}

// ── Synapse view ───────────────────────────────────────────────

export class SynapseView extends ItemView implements ViewContext {
	plugin: SynapsePlugin;

	// ── ViewContext bridge ─────────────────────────────
	// `ViewContext.view` — the controllers receive `this` view (see `ViewContext` in
	// `view/types.ts`); `app`, `plugin`, and `chatContainer` are already fields, and
	// `isStreaming`/`getVaultBasePath` exist below as method/field shapes adapted here.
	get view(): SynapseView { return this; }

	// ── State ────────────────────────────────────────────────────
	// Properties are non-private to allow access from view extension modules (src/view/).
	messages: ChatMessage[] = [];
	/**
	 * Tool-approval grants (rule strings, e.g. `Read(/abs/path/**)`) accumulated in memory for
	 * the life of the current conversation (issue #193 round 2). Injected into every query via
	 * `Options.settings` (`buildSessionConfig()`) so an **ask**-mode approval survives the Agent
	 * SDK's per-`send()` process respawn without ever writing to disk — see
	 * `buildInMemoryPermissionSettings()`'s doc comment in `agentService.ts`.
	 *
	 * Lives on `SynapseView`, not `Session`, deliberately: a `configDirty` change makes
	 * `ensureSession()` rebuild the `Session` object (issue #104), but the grants a user already
	 * approved this conversation must survive that rebuild — `buildSessionConfig()` reads this
	 * set fresh on every call, rebuild or not. Cleared only in `newConversation()`, never on a
	 * rebuild; grants added mid-conversation (no rebuild) reach the live `Session` via
	 * `Session.applyToolGrants()` instead (see the permission handler in
	 * `buildSessionConfig()`).
	 *
	 * One `Set` object per conversation: it moves to the background and back with it, and its
	 * identity is how late callbacks tell whether their conversation is still in front.
	 */
	sessionToolGrants: Set<string> = new Set();
	/** Latest `Session` of each conversation, so a late approval reaches the one that asked. */
	private readonly grantSessions = new WeakMap<Set<string>, Session>();
	/** The `Session` build in progress for a conversation — see `ensureSession()`. */
	private readonly sessionBuilds = new WeakMap<Set<string>, Promise<Session | null>>();
	/** The latest `handleSend()` of each conversation, so Stop can cancel it before the query starts. */
	private readonly pendingSends = new WeakMap<Set<string>, {cancelled: boolean}>();
	/**
	 * Last successful `supportedCommands()`/`supportedAgents()` capture (#130), held here
	 * rather than read only from `currentSession` (#163).
	 *
	 * The cache lives on `Session`, but `ensureSession()` builds a **new** `Session` on every
	 * `configDirty` change — switching model does it, via `applyReasoningToSession()` — and
	 * `newConversation()` replaces it outright. Reading only the current session's cache
	 * therefore made every CLI-provided slash command and subagent vanish from the pickers
	 * the moment the user changed a setting, falling back to the vault directory scan until
	 * the next turn completed. That looked like the user's skills disappearing.
	 *
	 * These lists describe the CLI installation and its cwd, not one conversation, so they
	 * stay valid across a session rebuild. Same reasoning as `sessionToolGrants` above: state
	 * the rebuild must not destroy belongs on the view. Refreshed on every capture; the current
	 * session's own cache still wins when it has one.
	 */
	lastSupportedCommands: SlashCommand[] | null = null;
	lastSupportedAgents: AgentInfo[] | null = null;
	/**
	 * Extension sources switched off for the foreground conversation (`SourceEntry.key`s from
	 * `view/sourceFilter.ts`). Per conversation: persisted in `ConversationContext`, cleared by
	 * `newConversation()`. Empty = everything on.
	 */
	disabledSources: Set<string> = new Set();
	/** Last context-usage snapshot, kept across Session rebuilds so the Sources popover can list sources. */
	lastContextUsage: SDKControlGetContextUsageResponse | null = null;
	/**
	 * Unfiltered extension inventory from `AgentService.probeExtensionInventory()` (no message needed),
	 * keyed by the working directory it was taken for. Preferred over `lastContextUsage`, which comes from
	 * a turn that already had the user's toggles applied and so omits whatever they disabled.
	 */
	sourceProbe: {cwd: string; usage: SDKControlGetContextUsageResponse; at: number} | null = null;
	sourceProbeInFlight: Promise<void> | null = null;
	currentSession: Session | null = null;
	agents: AgentConfig[] = [];
	models: ModelInfo[] = [];
	skills: SkillInfo[] = [];

	selectedAgent = '';
	selectedModel = '';
	enabledSkills: Set<string> = new Set();
	attachments: ChatAttachment[] = [];
	/** The workspace's live active note — tracked for the state line's "use active note" action. */
	activeNotePath: string | null = null;
	/**
	 * The note attached as this conversation's context. Follows `activeNotePath` until the
	 * conversation starts (`isConversationStarted()`); after that only the user changes it
	 * (`setContextNote()`), and it is persisted with the conversation's other context.
	 */
	contextNotePath: string | null = null;
	activeSelection: {filePath: string; fileName: string; text: string; startLine: number; startChar: number; endLine: number; endChar: number} | null = null;
	cursorPosition: {filePath: string; fileName: string; line: number; ch: number} | null = null;
	scopePaths: string[] = [];
	/** Vault-relative working directory; `''` = vault root. Changed only by the user. */
	workingDir = '';
	/** Absolute paths of temp files written for clipboard-pasted (blob) attachments — cleaned up on view unload. */
	attachmentTempFiles: Set<string> = new Set();

	isStreaming = false;
	/** A mid-run message is being prepared; a second Enter must not send it twice. */
	private steering = false;
	/** Built by `inputArea.build()`. */
	steerBar: HTMLElement | null = null;
	configDirty = true;
	streamingContent = '';
	renderScheduled = false;
	showDebugInfo = false;
	lastFullRenderLen = 0;
	fullRenderTimer: number | null = null;

	// ── Reasoning streaming state ──────────────────────────────
	streamingReasoning = '';
	reasoningEl: HTMLDetailsElement | null = null;
	reasoningBodyEl: HTMLElement | null = null;
	reasoningComplete = false;
	fullReasoningRenderTimer: number | null = null;

	// ── Turn-level metadata ────────────────────────────────────
	turnStartTime = 0;
	turnToolsUsed: string[] = [];
	turnUsage: {inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; model?: string} | null = null;
	activeToolCalls = new Map<string, {toolName: string; detailsEl: HTMLDetailsElement; startTime?: number}>();

	// ── Run-level guardrail counters (issue #88) ────────────────
	// Unlike turnStartTime/turnUsage above (reset per rendered assistant
	// message), these cover an entire handleSend() run. They travel with the
	// conversation to the background and back.
	runCounters: RunCounters = newRunCounters();

	// ── Task/plan tracking (TodoWrite, or TaskCreate/TaskUpdate) ─
	/**
	 * The single plan-state owner (audit §3, issue #236): the TodoWrite/TaskCreate/TaskUpdate
	 * branches of `handleSessionEvent()` delegate here; the same tracker class also backs
	 * background sessions (`sessionSidebar.ts`'s `BackgroundSession` owns its own live instance).
	 * `renderTodos` returned non-null is rendered via the renderer; the tracker itself is DOM-free.
	 */
	readonly taskPlanTracker: TaskPlanTracker = new TaskPlanTracker();
	/** Root element of the live task panel for the current turn, if a plan exists. */
	taskPanelEl: HTMLElement | null = null;
	/** Ticks while a task panel is visible to keep its elapsed-runtime label live. */
	taskPanelTimer: ReturnType<typeof setInterval> | null = null;

	// ── Session sidebar state ──────────────────────────────────
	/**
	 * Session-sidebar controller (composition refactor — same pattern as `search`;
	 * owns the sidebar DOM it builds, the sidebar-local filter/sort/width state, and the
	 * background-save/restore lifecycle). The view reaches it as `this.sidebar.…`.
	 */
	readonly sidebar: SessionSidebarController = new SessionSidebarController(this);

	activeSessions = new Map<string, BackgroundSession>();
	sessionList: import('./agentService').SessionMetadata[] = [];
	sessionNames: Record<string, string> = {};
	currentSessionId: string | null = null;
	/** First-prompt snippet used to name a new session once its id arrives via 'session.init'. */
	pendingSessionLabel: string | null = null;

	// ── Tab state ────────────────────────────────────────────────
	activeTab: 'chat' | 'search' = 'chat';

	// ── Search panel state ───────────────────────────────────────
	/**
	 * Search tab controller (composition refactor) — owns all former
	 * `search*` view state (agent/model/skills/workingDir, the search DOM refs, the
	 * live search sessions, `isSearching`). The view reaches it as `this.search.…`.
	 */
	readonly search: SearchPanelController = new SearchPanelController(this);

	// ── Config toolbar state ─────────────────────────────────────
	/**
	 * Config-toolbar controller (composition refactor — same pattern as `search`;
	 * owns the chat toolbar DOM refs it builds and the agent/model/reasoning/tools/cwd
	 * UI logic). The view reaches it as `this.configToolbar.…`.
	 */
	readonly configToolbar: ConfigToolbarController = new ConfigToolbarController(this);

	// ── Chat renderer state ──────────────────────────────────────
	/**
	 * Chat-renderer controller (composition refactor — same pattern as `search`;
	 * owns the chat-message/streaming rendering behavior). The streaming-lifecycle
	 * state it renders still lives on the view (sessionSidebar.ts reads/writes it
	 * directly for background sessions — see its class doc in view/chatRenderer.ts).
	 * The view reaches it as `this.renderer.…`.
	 */
	readonly renderer: ChatRendererController = new ChatRendererController(this);

	// ── Input area state ─────────────────────────────────────────
	/**
	 * Input-area controller (composition refactor — same pattern as `search`;
	 * owns the composer DOM it builds, the slash-command skill popup, and the
	 * editor selection-polling loop). The view reaches it as `this.inputArea.…`.
	 */
	readonly inputArea: InputAreaController = new InputAreaController(this);

	// ── DOM refs ─────────────────────────────────────────────────
	mainEl!: HTMLElement;
	tabBarEl!: HTMLElement;
	kickerEl!: HTMLElement;
	chatPanelEl!: HTMLElement;
	searchPanelEl!: HTMLElement;
	chatContainer!: HTMLElement;
	streamingBodyEl: HTMLElement | null = null;
	toolCallsContainer: HTMLElement | null = null;
	/** The composer textarea — built and assigned by `inputArea.build()`; read/cleared by `handleSend()`. */
	inputEl!: HTMLTextAreaElement;
	sendBtn!: HTMLButtonElement;
	// The agent/model selects and the cwd button stay view-owned DOM refs:
	// updateConfigUI() rebuilds the selects after every config reload and inputArea.ts
	// creates the cwd button in the state line; configToolbar reaches them through
	// ViewContext (see its accessors in view/configToolbar.ts).
	agentSelect!: HTMLSelectElement;
	modelSelect!: HTMLSelectElement;
	cwdBtnEl!: HTMLButtonElement;
	streamingComponent: Component | null = null;
	streamingWrapperEl: HTMLElement | null = null;

	// ── Config file watcher ──────────────────────────────────────
	configRefreshTimer: number | null = null;
	configLoading = false;
	configLoadedAt = 0;

	// ── Session sidebar DOM refs ─────────────────────────────────
	// The sidebar DOM refs moved to SessionSidebarController; `splitterEl` stays here —
	// buildUI() creates it (between chat panel and sidebar), the sidebar's
	// initSplitter() wires the drag behavior onto it.
	splitterEl!: HTMLElement;

	eventUnsubscribers: (() => void)[] = [];
	earlyEventBuffer: SessionEvent[] | readonly SessionEvent[] = [];

	constructor(leaf: WorkspaceLeaf, plugin: SynapsePlugin) {
		super(leaf);
		this.plugin = plugin;
		this.selectedAgent = this.plugin.settings?.featureAgents?.chat ?? '';
		this.selectedModel = '';
	}

	getViewType(): string {
		return SYNAPSE_VIEW_TYPE;
	}
	getDisplayText(): string {
		return 'Claude Synapse';
	}
	getIcon(): string {
		return SYNAPSE_ICON_ID;
	}

	saveSessionNames(): void {
		this.plugin.settings.sessionNames = {...this.sessionNames};
		void this.plugin.saveSettings();
	}

	/**
	 * Persist `sessionId`'s last-seen cumulative `total_cost_usd` (issue #269 AC-1), so a later
	 * cold resume of this same conversation from the sidebar (`sessionSidebar.ts`) can seed
	 * `createSession()`'s `initialCumulativeCostUsd` instead of starting with no baseline at all.
	 * Called from the `assistant.run_result` handler below with `Session.cumulativeCostUsd` (the
	 * raw last-seen total, not the per-run delta already reported in that event).
	 */
	saveSessionCostBaseline(sessionId: string, cumulativeCostUsd: number): void {
		this.plugin.settings.sessionCostBaselines = upsertSessionCostBaseline(
			this.plugin.settings.sessionCostBaselines, sessionId, cumulativeCostUsd,
		);
		void this.plugin.saveSettings();
	}

	// ── Conversation context (working directory, context note, scope) ──

	/**
	 * Whether the foreground conversation has started — from then on its context changes only
	 * through the user (`setWorkingDir()`, `setContextNote()`, the scope controls), never by
	 * switching notes.
	 */
	isConversationStarted(): boolean {
		return this.currentSessionId !== null || this.messages.length > 0;
	}

	/** The best available (unfiltered) usage snapshot to list extension sources from. */
	sourceInventoryUsage(): SDKControlGetContextUsageResponse | undefined {
		return this.sourceProbe?.usage ?? this.lastContextUsage ?? undefined;
	}

	/**
	 * Refresh `sourceProbe` for the current working directory — no message required. Shared in-flight
	 * promise so rapid popover opens don't spawn several CLIs; a probe younger than a minute for the same
	 * cwd is reused.
	 */
	refreshSourceProbe(): Promise<void> {
		const cwd = this.getWorkingDirectory();
		const fresh = this.sourceProbe && this.sourceProbe.cwd === cwd && Date.now() - this.sourceProbe.at < 60_000;
		if (fresh) return Promise.resolve();
		if (this.sourceProbeInFlight) return this.sourceProbeInFlight;
		const service = this.plugin.agentService;
		if (!service) return Promise.resolve();
		const run = (async () => {
			const usage = await service.probeExtensionInventory({cwd, plugins: getSynapsePluginConfig(this.app), app: this.app});
			if (usage) this.sourceProbe = {cwd, usage, at: Date.now()};
		})().finally(() => { this.sourceProbeInFlight = null; });
		this.sourceProbeInFlight = run;
		return run;
	}

	getConversationContext(): ConversationContext {
		return {
			workingDir: this.workingDir, notePath: this.contextNotePath, scopePaths: [...this.scopePaths],
			...(this.disabledSources.size > 0 ? {disabledSources: [...this.disabledSources]} : {}),
			model: this.selectedModel,
			agent: this.selectedAgent,
		};
	}

	/** True while `applyConversationContext()` drives the toolbar, so restoring never re-saves a half-applied state. */
	private restoringContext = false;

	/** Make `ctx` the foreground context and refresh the controls that show it. */
	applyConversationContext(ctx: ConversationContext): void {
		if (ctx.workingDir !== this.workingDir) this.configDirty = true;
		this.workingDir = ctx.workingDir;
		this.contextNotePath = ctx.notePath;
		this.scopePaths = [...ctx.scopePaths];
		const nextDisabled = new Set(ctx.disabledSources ?? []);
		if (nextDisabled.size !== this.disabledSources.size || [...nextDisabled].some(k => !this.disabledSources.has(k))) this.configDirty = true;
		this.disabledSources = nextDisabled;
		// Model and agent: legacy contexts carry neither (leave the toolbar alone; the sidebar falls
		// back to the session-name heuristic for the agent).
		const sel = resolveSavedSelection(ctx, this.agents.map(a => a.name), this.models.map(m => m.id));
		this.restoringContext = true;
		try {
			if (sel.agent !== undefined && sel.agent !== this.selectedAgent) this.configToolbar.selectAgent(sel.agent);
			// After the agent, so its preferred-model auto-switch can't override the saved model.
			if (sel.model !== undefined && sel.model !== this.selectedModel) this.configToolbar.setModel(sel.model);
		} finally {
			this.restoringContext = false;
		}
		this.configToolbar.updateSourcesButton();
		this.configToolbar.updateCwdButton();
		this.inputArea.renderScopeBar();
		this.inputArea.updateStateLine();
	}

	/**
	 * Persist the foreground context under the current session id, so reopening the
	 * conversation from the sidebar restores it. A no-op until the SDK has assigned the id —
	 * `session.init` calls this once it does.
	 */
	saveConversationContext(): void {
		if (!this.currentSessionId || this.restoringContext) return;
		this.plugin.settings.sessionContexts = upsertSessionContext(
			this.plugin.settings.sessionContexts, this.currentSessionId, this.getConversationContext(),
		);
		void this.plugin.saveSettings();
	}

	/** User-driven change of the context note (`null` = no note). */
	setContextNote(notePath: string | null): void {
		this.contextNotePath = notePath;
		this.inputArea.updateStateLine();
		this.saveConversationContext();
	}

	/** Keep the context note and persisted contexts pointing at a note the user renamed or moved. */
	private handleNoteRenamed(newPath: string, oldPath: string): void {
		if (this.activeNotePath === oldPath) this.activeNotePath = newPath;
		if (this.contextNotePath === oldPath) {
			this.contextNotePath = newPath;
			this.inputArea.updateStateLine();
		}
		const contexts = this.plugin.settings.sessionContexts;
		if (!contexts) return;
		let changed = false;
		for (const ctx of Object.values(contexts)) {
			if (ctx.notePath === oldPath) {
				ctx.notePath = newPath;
				changed = true;
			}
		}
		if (changed) void this.plugin.saveSettings();
	}

	registerInlineSession(sessionId: string, description: string): void {
		if (!sessionId) return; // no id (e.g. aborted query) — don't create a junk entry
		this.sessionNames[sessionId] = `[inline] ${description}`;
		this.saveSessionNames();

		if (!this.sessionList.some(s => s.sessionId === sessionId)) {
			const now = new Date();
			this.sessionList.unshift({
				sessionId,
				summary: '',
				lastModified: now.getTime(),
			});
		}

		if (this.chatPanelEl) {
			this.sidebar.renderSessionList();
		}
	}

	// ── Lifecycle ────────────────────────────────────────────────

	// ── External entry points (editorMenu.ts / modals call these on the view) ──
	// Thin delegates to the owning controller so those call sites stay untouched.

	/** @see InputAreaController.setPromptText */
	setPromptText(text: string): void { this.inputArea.setPromptText(text); }

	/** @see InputAreaController.addSelectionAttachment */
	addSelectionAttachment(text: string, info: SelectionInfo): void { this.inputArea.addSelectionAttachment(text, info); }

	/** @see InputAreaController.setScope */
	setScope(paths: string[]): void { this.inputArea.setScope(paths); }

	/** @see InputAreaController.setWorkingDir */
	setWorkingDir(folderPath: string): void { this.inputArea.setWorkingDir(folderPath); }

	/** @see InputAreaController.openSearchWithScope */
	openSearchWithScope(folderPath: string): void { this.inputArea.openSearchWithScope(folderPath); }

	/** @see InputAreaController.updateStateLine */
	updateStateLine(): void { this.inputArea.updateStateLine(); }

	/** @see InputAreaController.renderAttachments */
	renderAttachments(): void { this.inputArea.renderAttachments(); }

	/** @see InputAreaController.renderScopeBar */
	renderScopeBar(): void { this.inputArea.renderScopeBar(); }

	/** @see InputAreaController.updateActiveNote */
	updateActiveNote(): void { this.inputArea.updateActiveNote(); }

	// ── Lifecycle ────────────────────────────────────────────────

	async onOpen(): Promise<void> {
		// Header actions
		this.addAction('plus', 'New conversation', () => void this.newConversation());

		this.buildUI();

		// Load persisted state before rendering lists
		this.sessionNames = this.plugin.settings.sessionNames ?? {};
		// Drop legacy junk entries keyed by an empty session id (written by older
		// builds that named sessions before the SDK delivered the real id).
		if ('' in this.sessionNames) {
			delete this.sessionNames[''];
			this.saveSessionNames();
		}

		await this.loadAllConfigs();
		void this.sidebar.loadSessions();

		// Watch synapse folder for config changes and auto-refresh
		this.registerConfigFileWatcher();

		// Track active note and editor selection
		this.updateActiveNote();
		this.registerEvent(
			this.app.workspace.on('file-open', () => this.updateActiveNote())
		);
		this.registerEvent(
			this.app.vault.on('rename', (file, oldPath) => this.handleNoteRenamed(file.path, oldPath))
		);
		this.inputArea.startSelectionPolling();
	}

	async onClose(): Promise<void> {
		this.configToolbar.dispose();
		this.inputArea.destroy();
		if (this.configRefreshTimer) window.clearTimeout(this.configRefreshTimer);
		await this.search.disconnect();
		await this.disconnectAllSessions();
		if (this.attachmentTempFiles.size > 0) {
			await cleanupAttachmentTempFiles(Array.from(this.attachmentTempFiles));
			this.attachmentTempFiles.clear();
		}
	}

	// ── UI construction ──────────────────────────────────────────

	buildUI(): void {
		const root = this.containerEl.children[1] as HTMLElement;
		root.empty();
		root.addClass('synapse-root');

		// Main area (tab bar + panels)
		this.mainEl = root.createDiv({cls: 'synapse-main'});

		// Tab bar
		this.buildTabBar(this.mainEl);

		// ── Chat panel ───────────────────────────────────────
		this.chatPanelEl = this.mainEl.createDiv({cls: 'synapse-tab-panel synapse-tab-panel-chat'});

		// Chat content wrapper (chat + bottom)
		const chatContent = this.chatPanelEl.createDiv({cls: 'synapse-chat-content'});

		// Chat history (scrollable)
		this.chatContainer = chatContent.createDiv({cls: 'synapse-chat synapse-hide-debug'});
		this.renderer.renderWelcome();

		// Bottom panel
		const bottom = chatContent.createDiv({cls: 'synapse-bottom'});

		// Input area
		this.inputArea.build(bottom);

		// Config toolbar (agents, models, skills, tools, action buttons)
		this.configToolbar.build(bottom);

		// Splitter + session sidebar inside chat panel
		this.splitterEl = this.chatPanelEl.createDiv({cls: 'synapse-splitter'});
		this.sidebar.initSplitter();
		this.sidebar.build(this.chatPanelEl);

		// ── Search panel ─────────────────────────────────────
		this.searchPanelEl = this.mainEl.createDiv({cls: 'synapse-tab-panel synapse-tab-panel-search is-hidden'});
		this.search.build(this.searchPanelEl);
	}

	buildTabBar(parent: HTMLElement): void {
		this.tabBarEl = parent.createDiv({cls: 'synapse-tab-bar synapse-masthead'});
		this.tabBarEl.createSpan({cls: 'synapse-masthead-wordmark', text: 'Claude Synapse'});
		this.tabBarEl.createSpan({cls: 'synapse-rule-dot'});
		this.kickerEl = this.tabBarEl.createSpan({cls: 'synapse-masthead-kicker synapse-label-base', text: 'Chat'});
		this.tabBarEl.createSpan({cls: 'synapse-masthead-spacer'});

		const tabs: {id: 'chat' | 'search'; label: string}[] = [
			{id: 'chat', label: 'Chat'},
			{id: 'search', label: 'Search'},
		];
		for (const tab of tabs) {
			const btn = this.tabBarEl.createEl('button', {cls: 'synapse-masthead-tab synapse-tab synapse-label-base' + (tab.id === this.activeTab ? ' is-active' : ''), attr: {type: 'button'}});
			btn.dataset.tab = tab.id;
			btn.createSpan({cls: 'synapse-masthead-tab-label', text: tab.label});
			btn.addEventListener('click', () => this.switchTab(tab.id));
		}
		this.updateMastheadKicker();
	}

	switchTab(tab: 'chat' | 'search'): void {
		if (tab === this.activeTab) return;
		this.activeTab = tab;

		// Update tab bar active state
		this.tabBarEl.querySelectorAll('.synapse-tab').forEach(el => {
			el.toggleClass('is-active', (el as HTMLElement).dataset.tab === tab);
		});

		// Show/hide panels
		this.chatPanelEl.toggleClass('is-hidden', tab !== 'chat');
		this.searchPanelEl.toggleClass('is-hidden', tab !== 'search');

		this.updateMastheadKicker();
	}

	updateMastheadKicker(text?: string): void {
		if (!this.kickerEl) return;
		if (text !== undefined) {
			this.kickerEl.setText(text);
			this.kickerEl.setAttribute('title', text);
			return;
		}
		if (this.activeTab === 'search') {
			this.kickerEl.setText('Search');
			this.kickerEl.setAttribute('title', 'Search');
			return;
		}
		// In chat tab: show active session title if one exists, otherwise 'Chat'
		let title = '';
		if (this.currentSessionId) {
			const raw = this.sessionNames[this.currentSessionId]
				|| this.sessionList.find(s => s.sessionId === this.currentSessionId)?.summary;
			if (raw) {
				title = stripSessionTypePrefix(raw).trim();
				// Strip leading agent prefix if present (e.g. "General: ", "Writer: ")
				title = title.replace(/^[^:]+:\s*/, '').trim();
			}
		}
		const fullTitle = title || 'Chat';
		const displayTitle = fullTitle.length > 38 ? fullTitle.slice(0, 37).trim() + '…' : fullTitle;
		this.kickerEl.setText(displayTitle);
		this.kickerEl.setAttribute('title', fullTitle);
	}

	/**
	 * Refresh every display element that reflects which session is active and what
	 * agent/model/note it's currently using — the state line above the composer and the
	 * masthead kicker. Session-level mutations (switching sessions, restoring one from the
	 * background, resetting to a new conversation) can change both at once, e.g. via
	 * `restoreAgentFromSessionName()` changing `selectedAgent`; calling this single method at
	 * those sites — instead of remembering which of the individual `update*()` methods apply —
	 * is what keeps a future mutation site from forgetting one of them (issue #217; the two
	 * bugs fixed in 8a95229 were exactly this: a call site that mutated state but only
	 * refreshed one of the two).
	 *
	 * Not for every state mutation: a change that's purely local to one control (attachments,
	 * cwd, scope — see inputArea.ts) has no bearing on the masthead kicker, so those keep
	 * calling `updateStateLine()` directly rather than pulling in this wider refresh.
	 */
	refreshComposerState(): void {
		this.updateStateLine();
		this.updateMastheadKicker();
	}

	// ── Config loading ───────────────────────────────────────────

	async loadAllConfigs(options?: {silent?: boolean}): Promise<void> {
		if (this.configLoading) return;
		this.configLoading = true;
		try {
			// Lightweight scan for UI display
			const [agents, skills] = await Promise.all([
				scanAgents(this.app, normalizePath(`${SYNAPSE_FOLDER}/agents`)),
				scanSkills(this.app, normalizePath(`${SYNAPSE_FOLDER}/skills`)),
			]);
			this.agents = agents;
			this.skills = skills;

			// Enable all skills by default
			this.enabledSkills = new Set(this.skills.map(s => s.name));

			// Populate available models from AgentService
			if (this.plugin.agentService) {
				this.refreshProviderModels(this.plugin.agentService.getModels());
			}
		} catch (e) {
			console.error('Synapse: failed to load configs', e);
		} finally {
			this.configLoading = false;
			this.configLoadedAt = Date.now();
		}

		this.updateConfigUI();
		this.configDirty = true;
		if (!options?.silent) {
			new Notice(`Loaded ${this.agents.length} agent(s), ${this.models.length} model(s), ${this.skills.length} skill(s).`);
		}
	}

	refreshProviderModels(models: ModelInfo[]): void {
		this.models = models;

		const preferred = this.selectedModel;
		if (preferred === '') {
			// Stay at '' (Default model)
		} else if (preferred && models.some(m => m.id === preferred)) {
			this.selectedModel = preferred;
		} else {
			this.selectedModel = '';
		}

		this.configToolbar.populateModelSelect();
		if (this.selectedModel && this.models.some(m => m.id === this.selectedModel)) {
			this.modelSelect.value = this.selectedModel;
		} else {
			this.modelSelect.value = '';
		}
	}

	registerConfigFileWatcher(): void {
		const DEBOUNCE_MS = 500;

		const scheduleRefresh = (filePath: string) => {
			const base = normalizePath(SYNAPSE_FOLDER);
			if (!filePath.startsWith(base + '/')) return;
			if (this.configLoading || (Date.now() - this.configLoadedAt < 2_000)) return;
			debugTrace(`Claude Synapse: config file changed: ${filePath}`);
			if (this.configRefreshTimer) window.clearTimeout(this.configRefreshTimer);
			this.configRefreshTimer = window.setTimeout(() => {
				this.configRefreshTimer = null;
				void this.loadAllConfigs({silent: true});
			}, DEBOUNCE_MS);
		};

		this.registerEvent(
			this.app.vault.on('modify', (file) => scheduleRefresh(file.path))
		);
		this.registerEvent(
			this.app.vault.on('create', (file) => scheduleRefresh(file.path))
		);
		this.registerEvent(
			this.app.vault.on('delete', (file) => scheduleRefresh(file.path))
		);
		this.registerEvent(
			this.app.vault.on('rename', (file, oldPath) => {
				scheduleRefresh(file.path);
				scheduleRefresh(oldPath);
			})
		);
	}

	updateConfigUI(): void {
		// Agents — sourced from the live CLI's supportedAgents() (issue #130) when a session
		// has captured one, else the directory scan; see `getEffectiveAgents()`.
		const agents = this.configToolbar.getEffectiveAgents();
		this.agentSelect.empty();
		const noAgent = this.agentSelect.createEl('option', {text: 'Auto', attr: {value: ''}});
		noAgent.value = '';
		for (const agent of agents) {
			const opt = this.agentSelect.createEl('option', {text: agent.name});
			opt.value = agent.name;
			opt.title = agent.instructions;
		}
		if (this.selectedAgent === '') {
			this.agentSelect.value = '';
			this.agentSelect.title = '';
		} else if (this.selectedAgent && agents.some(a => a.name === this.selectedAgent)) {
			this.agentSelect.value = this.selectedAgent;
			const selAgent = agents.find(a => a.name === this.selectedAgent);
			this.agentSelect.title = selAgent ? selAgent.instructions : '';
		} else {
			this.selectedAgent = '';
			this.agentSelect.value = '';
			this.agentSelect.title = '';
		}
		this.agentSelect.toggleClass('is-active', this.selectedAgent !== '');

		// Auto-select agent's preferred model
		const selectedAgentConfig = agents.find(a => a.name === this.selectedAgent);
		const resolvedModel = this.configToolbar.resolveModelForAgent(selectedAgentConfig, this.selectedModel || undefined);
		if (resolvedModel) {
			this.selectedModel = resolvedModel;
		}

		// Models
		this.configToolbar.populateModelSelect();
		if (this.selectedModel === '') {
			this.modelSelect.value = '';
		} else if (this.selectedModel && this.models.some(m => m.id === this.selectedModel)) {
			this.modelSelect.value = this.selectedModel;
		} else {
			this.selectedModel = '';
			this.modelSelect.value = '';
		}
		this.modelSelect.toggleClass('is-active', this.selectedModel !== '');

		// Apply agent's tools and skills filter — applyAgentToolsAndSkills() already calls
		// updateToolsBadge() internally, and populateModelSelect() above already calls
		// updateStateLine(), so neither is repeated here (#217).
		const selectedAgentForFilter = agents.find(a => a.name === this.selectedAgent);
		this.configToolbar.applyAgentToolsAndSkills(selectedAgentForFilter);
		this.configToolbar.updateReasoningBadge();
		this.configToolbar.updateCwdButton();

		// Update search panel dropdowns
		this.search.updateSearchConfigUI();
	}

	// ── Send & abort ─────────────────────────────────────────────

	async handleSend(): Promise<void> {
		const rawInput = this.inputEl.value.trim();
		if (!rawInput) return;
		if (this.isStreaming) {
			await this.handleSteer(rawInput);
			return;
		}

		if (!this.plugin.agentService) {
			new Notice('Synapse is not configured.');
			return;
		}

		const prompt = rawInput;
		const displayPrompt = rawInput;

		// The user can switch conversations or press Stop during any await below.
		const conversation = this.sessionToolGrants;
		const run = {cancelled: false};
		this.pendingSends.set(conversation, run);
		const isForeground = () => this.sessionToolGrants === conversation;

		// Native `/model` (issue #279): no session work, no CLI round-trip.
		const modelArg = parseModelCommand(rawInput);
		if (modelArg !== undefined) {
			this.handleModelCommand(rawInput, modelArg);
			return;
		}

		// Slash commands/skills reach the CLI verbatim (issue #279): the CLI treats everything
		// after `/name` as the command argument, so per-turn context must not be appended.
		const knownCommands = [
			...(this.lastSupportedCommands ?? []).map(c => c.name),
			...this.skills.map(s => s.name),
		];
		const isSlashCommand = isSlashCommandInput(rawInput, knownCommands);

		// Snapshot attachments and scope
		// Manual attachments/scope are not sent with slash commands (the raw text only), so they
		// are neither shown nor consumed; they stay staged for the next normal message.
		const currentAttachments = isSlashCommand ? [] : [...this.attachments];
		// Auto-include live editor selection or the conversation's context note (not for slash
		// commands). A context note that has since been deleted is skipped, not sent as a dead path.
		const contextNotePath = this.contextNotePath && this.app.vault.getAbstractFileByPath(this.contextNotePath) instanceof TFile
			? this.contextNotePath
			: null;
		if (!isSlashCommand && this.activeSelection && !currentAttachments.some(a => a.type === 'selection' && a.path === this.activeSelection!.filePath && !a.absolutePath)) {
			const sel = this.activeSelection;
			const displayName = sel.startLine === sel.endLine
				? `${sel.fileName}:${sel.startLine}`
				: `${sel.fileName}:${sel.startLine}-${sel.endLine}`;
			currentAttachments.push({
				type: 'selection',
				name: displayName,
				path: sel.filePath,
				content: sel.text,
				selection: {
					startLine: sel.startLine,
					startChar: sel.startChar,
					endLine: sel.endLine,
					endChar: sel.endChar,
				},
			});
		} else if (!isSlashCommand && contextNotePath && !currentAttachments.some(a => (a.type === 'file' || a.type === 'selection') && a.path === contextNotePath && !a.absolutePath)) {
			const name = contextNotePath.split('/').pop() || contextNotePath;
			currentAttachments.push({type: 'file', name, path: contextNotePath});
		}

		// Auto-include note-embedded images (AC-1 through AC-8)
		if (!isSlashCommand && this.plugin.settings.autoIncludeNoteImages && contextNotePath) {
			try {
				const noteFile = this.app.vault.getAbstractFileByPath(contextNotePath);
				if (noteFile instanceof TFile) {
					const noteContent = await this.app.vault.cachedRead(noteFile);
					const embeddedImages = resolveNoteImageEmbeds(noteContent, contextNotePath, this.app);

					// Determine effective cap: min of plugin setting and SDK model limit
					const selectedModelInfo = this.models.find(m => m.id === this.selectedModel);
					const sdkLimit = selectedModelInfo?.capabilities?.limits?.['vision'] as {max_prompt_images?: number} | undefined;
					const maxPromptImages = sdkLimit?.max_prompt_images;
					const configuredCap = Math.max(1, Math.min(20, this.plugin.settings.maxNoteImages));
					const effectiveCap = maxPromptImages != null ? Math.min(configuredCap, maxPromptImages) : configuredCap;

					// Deduplicate against manually attached images (match by vault-relative path)
					const existingPaths = new Set(
						currentAttachments
							.filter(a => (a.type === 'image' || a.type === 'file') && a.path && !a.absolutePath)
							.map(a => a.path)
					);

					let added = 0;
					for (const imgFile of embeddedImages) {
						if (added >= effectiveCap) break;
						if (existingPaths.has(imgFile.path)) continue;
						currentAttachments.push({
							type: 'image',
							name: imgFile.name,
							path: imgFile.path,
						});
						existingPaths.add(imgFile.path);
						added++;
					}
				}
			} catch (e) {
				console.error('[synapse] Failed to resolve note-embedded images:', e);
			}
		}

		// Superseded while reading the note: nothing has been shown or consumed yet.
		if (!isForeground() || this.pendingSends.get(conversation) !== run) return;

		const currentScopePaths = isSlashCommand ? [] : [...this.scopePaths];

		const sendPrompt = prompt;
		// Read now: after a switch these describe the other conversation.
		const workingDirectory = this.getWorkingDirectory();
		const effectiveAgentName = this.selectedAgent;
		const cursorPosition = this.cursorPosition;
		const activeSelection = this.activeSelection;

		// Update UI
		this.renderer.addUserMessage(displayPrompt, currentAttachments, currentScopePaths);
		this.inputEl.value = '';
		this.inputEl.setCssProps({'--input-height': 'auto'});
		if (!isSlashCommand) {
			this.attachments = [];
			this.inputArea.renderAttachments();
		}

		// Begin streaming
		this.isStreaming = true;
		this.streamingContent = '';
		this.lastFullRenderLen = 0;
		this.renderer.clearReasoningState();
		this.renderer.updateSendButton();
		this.sidebar.renderSessionList();  // Show green active dot
		this.renderer.addAssistantPlaceholder();

		// Reset run-level guardrail counters (issue #88) — a fresh run starts here,
		// distinct from the per-message turnStartTime/turnUsage reset in
		// finalizeStreamingMessage().
		const counters = newRunCounters();
		this.runCounters = counters;

		try {
			const session = await this.ensureSession();
			if (run.cancelled) return;
			if (!session) {
				this.returnUnsentPrompt(rawInput);
				return;
			}

			// Remember the first prompt so the session can be named once the SDK
			// assigns a session id (delivered via the 'session.init' event during
			// the first send — the id is not known before that).
			this.pendingSessionLabel = prompt.length > 40 ? prompt.slice(0, 40) + '…' : prompt;

			// Clipboard-pasted image attachments (type: 'blob', base64 data, no path) are
			// written to temp files first so they can be inlined into the prompt like any
			// other file attachment. Temp files are tracked for cleanup on session end / unload.
			const vaultBasePath = this.getVaultBasePath();
			const blobPaths = await materializeBlobAttachments(currentAttachments);
			for (const tempPath of blobPaths.values()) {
				this.attachmentTempFiles.add(tempPath);
			}

			// Per-turn volatile context (issue #201) — context note, Working directory, the
			// vault-structure block, and the current agent all vary between turns of the same
			// resumed conversation, so they're delivered here in the user message rather than
			// `systemPrompt.append` (built once, session-stable, in `buildSessionConfig()`) —
			// a change here only costs this turn's own tokens instead of invalidating the
			// cached prefix and everything behind it.
			const turnContext = isSlashCommand ? '' : buildTurnContextBlock({
				app: this.app,
				vaultRoot: vaultBasePath.replace(/\\/g, '/'),
				activeNotePath: contextNotePath ?? undefined,
				workingDirectory: workingDirectory.replace(/\\/g, '/'),
				agentName: effectiveAgentName || 'Auto',
			});

			const fullPrompt = isSlashCommand
				? sendPrompt
				: buildPrompt(sendPrompt, currentAttachments, cursorPosition, activeSelection, vaultBasePath, blobPaths, currentScopePaths) + turnContext;
			const additionalDirectories = computeAdditionalDirectories({
				attachments: currentAttachments,
				blobPaths,
				vaultBasePath,
				workingDirectory,
				scopePaths: currentScopePaths,
				app: this.app,
			});

			// Every model — Claude or local — runs through the real Agent SDK with `resume`
			// for continuity and the agentic `Read` tool for images (a path inlined by
			// buildPrompt() is all the model needs to actually see an attachment's content),
			// since the local ReAct loop was removed (#220). There is no history/image
			// bridging to do: the CLI's own session owns the transcript.
			const promptForSend = fullPrompt;

			if (run.cancelled) return;
			// Still this conversation's run if it moved to the background; otherwise it was
			// disconnected when the user left, and sending would orphan it.
			if (!isForeground() && ![...this.activeSessions.values()].some(bg => bg.session === session)) {
				this.returnUnsentPrompt(rawInput);
				return;
			}

			const costLimit = this.plugin.settings.loopCostThresholdUsd;
			const message = {
				prompt: promptForSend,
				// Without it the plugin-folder settings.json (saved allow and deny rules) is not applied.
				app: this.app,
				...(additionalDirectories.length > 0 ? {additionalDirectories} : {}),
				...(costLimit > 0 ? {maxBudgetUsd: costLimit} : {}),
			};
			try {
				await session.send(message);
			} catch (sendErr) {
				// If the session is stale (e.g. SDK restarted), invalidate and retry once
				if (!String(sendErr).includes('Session not found') || !isForeground() || run.cancelled) throw sendErr;
				this.unsubscribeEvents();
				this.currentSession = null;
				this.currentSessionId = null;
				this.configDirty = true;
				const fresh = await this.ensureSession();
				if (!fresh || run.cancelled) return;
				await fresh.send(message);
			}
		} catch (e) {
			// A background run records its own errors; a stopped one has nothing to report.
			if (!isForeground() || run.cancelled) return;
			this.renderer.finalizeStreamingMessage();
			// DEBUG: log full error with stack trace
			console.error('[synapse] Send error:', e);
			if (e instanceof Error) {
				console.error('[synapse] Stack:', e.stack);
			}
			// A guardrail-triggered abort (checkLoopThresholds() -> handleAbort()) rejects
			// this send() call — that rejection is an expected consequence of the abort, not
			// a second failure. The guardrail's specific reason was already shown; don't
			// re-report it here as a generic "Error: Operation aborted". Same rationale as
			// the session.error handler above.
			if (!counters.autoCancelled) {
				this.renderer.addInfoMessage(this.formatErrorForChat(String(e)));
			}
		}
	}

	/**
	 * A message typed while Claude works: it goes into the current run, which keeps going. It
	 * carries the staged attachments only; the run already has the note and folder context.
	 */
	private async handleSteer(rawInput: string): Promise<void> {
		if (this.steering) return;
		const session = this.currentSession;
		if (rawInput.startsWith('/')) {
			new Notice('Synapse: commands can be sent once Claude has finished.');
			return;
		}
		this.steering = true;
		try {
			const conversation = this.sessionToolGrants;
			const attachments = [...this.attachments];
			const vaultBasePath = this.getVaultBasePath();
			const blobPaths = await materializeBlobAttachments(attachments);
			for (const tempPath of blobPaths.values()) this.attachmentTempFiles.add(tempPath);
			if (this.sessionToolGrants !== conversation) return;
			// A run cannot be given more directories once it has started.
			const needed = computeAdditionalDirectories({
				attachments, blobPaths, vaultBasePath,
				workingDirectory: session?.cwd ?? this.getWorkingDirectory(),
				app: this.app,
			});
			if (session && !session.runCanRead(needed)) {
				new Notice('Synapse: attachments from outside the working folder can be sent once Claude has finished.');
				return;
			}
			const message: ChatMessage = {
				id: `u-${Date.now()}`,
				role: 'user',
				content: rawInput,
				timestamp: Date.now(),
				...(attachments.length > 0 ? {attachments} : {}),
			};
			const prompt = buildPrompt(rawInput, attachments, this.cursorPosition, null, vaultBasePath, blobPaths, []);
			if (!session?.steer(prompt, message)) {
				new Notice('Synapse: Claude cannot take a message right now. Try again in a moment.');
				return;
			}
			if (this.inputEl.value.trim() === rawInput) {
				this.inputEl.value = '';
				this.inputEl.setCssProps({'--input-height': 'auto'});
			}
			this.attachments = this.attachments.filter(a => !attachments.includes(a));
			this.inputArea.renderAttachments();
			this.renderPendingSteers();
		} finally {
			this.steering = false;
		}
	}

	/** Messages waiting for Claude's next step, shown above the composer. */
	renderPendingSteers(): void {
		if (!this.steerBar) return;
		const pending = this.currentSession?.pendingSteers ?? [];
		this.steerBar.empty();
		this.steerBar.toggleClass('is-hidden', pending.length === 0);
		for (const message of pending) {
			this.steerBar.createDiv({cls: 'synapse-steer-item', text: `Queued: ${message.content}`, attr: {title: message.content}});
		}
	}

	/** Give back messages Claude never read. */
	private returnDroppedSteers(messages: ChatMessage[]): void {
		const texts = [...messages.map(m => m.content), this.inputEl.value].filter(t => t.trim());
		this.inputEl.value = texts.join('\n\n');
		this.attachments.push(...messages.flatMap(m => m.attachments ?? []));
		this.inputArea.renderAttachments();
		this.renderPendingSteers();
		this.renderer.addInfoMessage('Claude did not read your queued message. It is back in the composer.');
	}

	/** Give back a prompt that was never sent because its conversation is gone. */
	private returnUnsentPrompt(text: string): void {
		if (!this.inputEl.value) this.inputEl.value = text;
		new Notice('Synapse: message not sent because you switched conversations before it started.');
	}

	/** Native `/model [name]` (issue #279): show or change the footer model selection. */
	private handleModelCommand(rawInput: string, arg: string): void {
		this.renderer.addUserMessage(rawInput, [], []);
		this.inputEl.value = '';
		this.inputEl.setCssProps({'--input-height': 'auto'});
		if (!arg) {
			this.renderer.addInfoMessage(formatModelStatus(this.selectedModel, this.models));
			return;
		}
		const match = resolveModelCommandArg(arg, this.models);
		if (!match) {
			this.renderer.addInfoMessage(this.models.length === 0
				? 'The model list has not loaded yet. Try again in a moment.'
				: 'Unknown model. Type /model to see the available models.');
			return;
		}
		this.configToolbar.setModel(match.id);
		this.configDirty = true;
		this.renderer.addInfoMessage(`Model set to ${match.name}.`);
	}

	async handleAbort(): Promise<void> {
		const conversation = this.sessionToolGrants;
		const run = this.pendingSends.get(conversation);
		if (run) run.cancelled = true;

		if (this.currentSession) {
			try {
				await this.currentSession.abort();
			} catch { /* ignore */ }
		}
		if (this.sessionToolGrants !== conversation) return;

		// If no content was streamed yet, replace "Thinking..." with "Cancelled"
		if (!this.streamingContent && this.streamingBodyEl) {
			this.streamingBodyEl.empty();
			this.streamingBodyEl.createDiv({cls: 'synapse-thinking synapse-cancelled', text: 'Cancelled'});
		}

		this.renderer.finalizeStreamingMessage();
	}

	/**
	 * Interactive Tier-1 loop guardrails (issue #88). Checked on every
	 * `assistant.turn_start` / `assistant.usage` event of the current run. Distinct
	 * from the SDK's raw `maxTurns`: a plugin-side cap that auto-cancels via
	 * `Session.abort()` and shows a specific reason. Cost is not checked here: it is
	 * only known when a run ends, so the SDK enforces that limit.
	 */
	checkLoopThresholds(): void {
		if (this.runCounters.autoCancelled || !this.isStreaming) return;

		const reason = exceededLimitReason(this.runCounters, this.plugin.settings);
		if (!reason) return;

		this.runCounters.autoCancelled = true;
		this.renderer.addInfoMessage(reason);
		void this.handleAbort();
	}

	// ── Session management ───────────────────────────────────────

	/**
	 * The foreground conversation's `Session`, building or rebuilding it if needed. `null` when
	 * the user moved to another conversation meanwhile; nothing is adopted then.
	 */
	async ensureSession(): Promise<Session | null> {
		const conversation = this.sessionToolGrants;
		// One build at a time: a second one would start from the half-torn-down state.
		const inFlight = this.sessionBuilds.get(conversation);
		if (inFlight) {
			await inFlight.catch(() => {});
			return this.sessionToolGrants === conversation ? this.ensureSession() : null;
		}
		if (this.currentSession && !this.configDirty) return this.currentSession;

		const build = this.buildSession(conversation);
		this.sessionBuilds.set(conversation, build);
		try {
			return await build;
		} finally {
			this.sessionBuilds.delete(conversation);
		}
	}

	private async buildSession(conversation: Set<string>): Promise<Session | null> {
		// Carry the conversation across a configDirty rebuild: the outgoing session's
		// sessionId (once it has one — a session that never sent a message has none to
		// carry) is threaded through as `resume` on the rebuilt config below. Without
		// this, the new Session() starts with an empty `_sessionId` and no seeding path,
		// so send() silently omits `resume` and the conversation is lost on every config
		// change (issue #104).
		// `currentSessionId` covers a previous rebuild that failed after the teardown.
		const resumeSessionId = this.currentSession?.resumeSessionId ?? this.currentSessionId ?? undefined;
		// Carry the outgoing session's cost-delta baseline across the rebuild too (issue
		// #264 AC-4) — without this, the rebuilt Session's first `result` would have no
		// `lastCumulativeCostUsd` to diff against and would report the whole resumed
		// conversation's cumulative cost as if it were this one run's cost.
		const initialCumulativeCostUsd = this.currentSession?.cumulativeCostUsd;

		// Tear down existing session
		const outgoing = this.currentSession;
		if (outgoing) {
			this.unsubscribeEvents();
			this.currentSession = null;
			try {
				await outgoing.disconnect();
			} catch { /* ignore */ }
		}
		if (this.sessionToolGrants !== conversation) return null;

		const sessionConfig = this.buildSessionConfig({
			model: this.selectedModel || undefined,
			selectedAgentName: this.selectedAgent,
			resume: resumeSessionId,
		});

		// The callback outlives this build, so it only ever feeds its own buffer: a session left
		// running in the background must not leak events into the next one's replay.
		const buffer: SessionEvent[] = [];
		this.earlyEventBuffer = buffer;
		const onEvent = (event: SessionEvent) => {
			if (this.earlyEventBuffer === buffer) buffer.push(event);
		};
		const session = await this.plugin.agentService!.createSession(sessionConfig, onEvent, initialCumulativeCostUsd);
		if (this.sessionToolGrants !== conversation) {
			void session.disconnect().catch(() => {});
			return null;
		}
		this.currentSession = session;
		// For a brand-new session the id is unknown until the first send() streams a
		// message; 'session.init' delivers it (handled in handleSessionEvent).
		this.currentSessionId = session.resumeSessionId ?? null;

		this.configDirty = false;
		this.registerSessionEvents();
		// A rebuilt Session starts with an empty query-metadata cache (issue #130) — hide
		// the gauge and fall back to the directory scan for agents/skills until this
		// session's own first turn captures fresh values.
		this.configToolbar.updateContextIndicator();

		// Add resumed sessions to the list immediately; brand-new sessions are added
		// when 'session.init' delivers their real id (an empty-id entry here would
		// leave a junk row the sidebar can never resolve).
		if (this.currentSessionId && !this.sessionList.some(s => s.sessionId === this.currentSessionId)) {
			const now = new Date();
			this.sessionList.unshift({
				sessionId: this.currentSessionId,
				summary: '',
				lastModified: now.getTime(),
			});
		}
		this.sidebar.renderSessionList();
		return session;
	}

	/** Central event dispatcher — used by both onEvent (early) and typed handlers. */
	handleSessionEvent(event: SessionEvent): void {
		switch (event.type) {
			case 'session.init': {
				// First message of a new session delivered its id — adopt it, name the
				// session from the first prompt, and surface it in the sidebar.
				const {sessionId} = event.data;
				if (!sessionId) break;
				this.currentSessionId = sessionId;
				if (!this.sessionNames[sessionId] && this.pendingSessionLabel) {
					const agentName = this.selectedAgent || 'Chat';
					this.sessionNames[sessionId] = `[chat] ${agentName}: ${this.pendingSessionLabel}`;
					this.saveSessionNames();
					this.updateMastheadKicker();
				}
				this.pendingSessionLabel = null;
				// The conversation now has an id to file its context under.
				this.saveConversationContext();
				if (!this.sessionList.some(s => s.sessionId === sessionId)) {
					this.sessionList.unshift({
						sessionId,
						summary: '',
						lastModified: Date.now(),
					});
				}
				this.sidebar.renderSessionList();
				break;
			}
			case 'assistant.turn_start':
				if (this.turnStartTime === 0) {
					this.turnStartTime = Date.now();
				}
				this.runCounters.turns++;
				this.checkLoopThresholds();
				break;
			case 'assistant.reasoning_delta':
				this.renderer.appendReasoningDelta(event.data.deltaContent);
				break;
			case 'assistant.message_delta':
				this.renderer.appendDelta(event.data.deltaContent);
				break;
			case 'assistant.message':
				if (event.data.content !== this.streamingContent) {
					this.streamingContent = event.data.content;
					if (this.streamingBodyEl) {
						void this.renderer.updateStreamingRender();
					}
				}
				break;
			case 'assistant.usage': {
				// input + output only — `assistant.usage` (dispatched in agentService.ts)
				// never carries cache token fields (see `SessionEvents` in agentService.ts),
				// so `turnUsage`'s cache fields stay at 0 rather than implying cache usage
				// is tracked. See specs/chat-view.md.
				const {inputTokens, outputTokens, model} = event.data;
				if (!this.turnUsage) {
					this.turnUsage = {inputTokens, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0, model};
				} else {
					this.turnUsage.inputTokens += inputTokens;
					this.turnUsage.outputTokens += outputTokens;
					if (model) this.turnUsage.model = model;
				}
				this.runCounters.totalTokens += inputTokens + outputTokens;
				this.checkLoopThresholds();
				break;
			}
			case 'assistant.run_result': {
				// The SDK stops a run at the dollar limit, but the last step can overshoot it and
				// still succeed. A run it did stop is reported by `session.error` alone.
				const costThreshold = this.plugin.settings.loopCostThresholdUsd;
				const {totalCostUsd, costUnknown, limit} = event.data;
				if (!limit && !costUnknown && costThreshold > 0 && totalCostUsd >= costThreshold) {
					this.renderer.addInfoMessage(
						`Claude Synapse: this run cost $${totalCostUsd.toFixed(4)}, over your $${costThreshold.toFixed(2)} budget.`
					);
				}
				// Persist this session's raw cumulative cost baseline (issue #269 AC-1) so a
				// future cold resume from the sidebar can seed `initialCumulativeCostUsd`
				// instead of starting with no baseline — see `saveSessionCostBaseline()`.
				// `totalCostUsd` above is already the per-run delta; the raw cumulative value
				// (what CLI >= 2.1.277 actually reports) lives on the Session itself.
				if (this.currentSessionId && typeof this.currentSession?.cumulativeCostUsd === 'number') {
					this.saveSessionCostBaseline(this.currentSessionId, this.currentSession.cumulativeCostUsd);
				}
				break;
			}
			case 'session.idle':
				if (this.streamingReasoning && !this.reasoningComplete) {
					this.renderer.finalizeReasoning();
				}
				this.renderer.finalizeStreamingMessage();
				// Agent/skill lists refresh here rather than on `session.metadata` (issue
				// #130): that event fires once per `assistant` message, and `updateConfigUI()`
				// mutates session configuration (see the `session.metadata` case). The cache
				// is one turn stale by design, so end-of-turn is the natural refresh point.
				this.updateConfigUI();
				break;
			case 'session.error': {
				const {error: errMsg, limit} = event.data;
				if (this.currentSession) {
					try { void this.currentSession.abort(); } catch { /* ignore */ }
				}
				this.renderer.finalizeStreamingMessage();
				// checkLoopThresholds() already reported the specific guardrail reason and
				// triggered this abort — the resulting session.error is an expected
				// consequence of that cancellation, not a second failure to report.
				if (!this.runCounters.autoCancelled) {
					this.renderer.addInfoMessage(limit ? errMsg : this.formatErrorForChat(errMsg));
				}
				break;
			}
			case 'tool.execution_start': {
				const {toolName, toolCallId, input: toolInput} = event.data;
				this.turnToolsUsed.push(toolName);
				// Task-plan state machine (TodoWrite/TaskCreate/TaskUpdate) lives on the tracker
				// (audit §3, #236) — the same class the background path uses. A consumed event
				// with todos renders them; anything else falls through to generic rendering.
				const plan = this.taskPlanTracker.onToolStart(toolName, toolCallId, toolInput);
				if (plan.renderTodos) {
					this.renderer.renderTaskPanel(plan.renderTodos);
					break;
				}
				if (plan.handled) break;
				this.renderer.addToolCallBlock(toolCallId, toolName, toolInput);
				break;
			}
			case 'tool.execution_complete': {
				const {toolCallId, toolName, success, result, error: toolError} = event.data;
				const plan = this.taskPlanTracker.onToolComplete(toolCallId, toolName, result, toolError);
				if (plan.renderTodos) {
					this.renderer.renderTaskPanel(plan.renderTodos);
					break;
				}
				if (plan.handled) break;
				this.renderer.completeToolCallBlock(toolCallId, success, result, toolError);
				// Surface a clear, actionable message for transient-looking write/edit
				// failures (e.g. a file locked by sync or open elsewhere) instead of
				// leaving the user to dig the raw error out of the collapsed tool block.
				if (toolError) {
					const friendly = friendlyWriteToolError(toolName, toolError.message);
					if (friendly) this.renderer.addInfoMessage(friendly);
				}
				break;
			}
			case 'user.message_delivered':
				// The answer so far stays above the message; the rest goes below it.
				this.renderer.finalizeStreamingMessage({continues: true});
				this.renderer.showUserMessage(event.data.message);
				this.isStreaming = true;
				this.renderer.updateSendButton();
				this.renderer.addAssistantPlaceholder();
				break;
			case 'user.messages_dropped':
				this.returnDroppedSteers(event.data.messages);
				break;
			case 'session.compaction_complete':
				this.renderer.addCompactionCompleteBlock(event.data);
				break;
			case 'session.metadata':
				// Capture-and-cache refresh (issue #130) — Session already holds the
				// authoritative cache (`cachedContextUsage`/`cachedSupportedCommands`/
				// `cachedSupportedAgents`); this event just tells the view it's time to
				// re-read those getters.
				//
				// Only the read-only gauge refreshes here. This event fires once per
				// `assistant` message, i.e. repeatedly *mid-turn*, and `updateConfigUI()`
				// is not a read-only render: it rebuilds the agent `<select>`, resets
				// `selectedAgent` when the newly-preferred list doesn't contain the current
				// selection, and re-runs `applyAgentToolsAndSkills()`, which rewrites
				// `enabledSkills`. Doing that while a turn is in flight would mutate the
				// session's own configuration underneath it. The agent/skill lists refresh
				// on `session.idle` instead.
				//
				// The captured lists are also mirrored onto the view so they survive the
				// `Session` rebuild that any config change triggers (#163) — see
				// `lastSupportedCommands`.
				if (this.currentSession?.cachedSupportedCommands) {
					this.lastSupportedCommands = this.currentSession.cachedSupportedCommands;
				}
				if (this.currentSession?.cachedSupportedAgents) {
					this.lastSupportedAgents = this.currentSession.cachedSupportedAgents;
				}
				// Only while nothing is switched off: a snapshot from a filtered turn omits the disabled sources.
				if (this.currentSession?.cachedContextUsage && this.disabledSources.size === 0) {
					this.lastContextUsage = this.currentSession.cachedContextUsage;
				}
				this.configToolbar.updateContextIndicator();
				break;
		}
	}

	registerSessionEvents(): void {
		if (!this.currentSession) return;
		const session = this.currentSession;
		this.grantSessions.set(this.sessionToolGrants, session);

		// Replay any events that arrived via onEvent before typed handlers were registered
		const buffered = this.earlyEventBuffer;
		this.earlyEventBuffer = EMPTY_EVENT_BUFFER;
		for (const event of buffered) {
			this.handleSessionEvent(event);
		}

		// Register typed handlers for future events.
		//
		// **This list is the only live delivery path, so an event type missing from it is
		// silently never handled.** `ensureSession()`'s `onEvent` callback does not delegate
		// to `handleSessionEvent` — it only *buffers* events until this method runs, and once
		// `earlyEventBuffer` is swapped for `EMPTY_EVENT_BUFFER` above it drops everything it
		// receives. (A previous version of this comment claimed onEvent delegated directly;
		// it does not, and #130's `session.metadata` was dead on arrival because of it.)
		// Add every new SessionEvents key here.
		//
		// `session.on()` hands the handler bare `data`, typed per key — `forward()` re-wraps it
		// into the `{type, data}` shape `handleSessionEvent()` (shared with the early-buffer
		// replay above) switches on, without any cast at the call sites below.
		const forward = <K extends keyof SessionEvents>(type: K) => (data: SessionEvents[K]) => {
			this.handleSessionEvent({type, data} as SessionEvent);
		};
		this.eventUnsubscribers.push(
			session.on('session.init', forward('session.init')),
			session.on('assistant.turn_start', forward('assistant.turn_start')),
			session.on('assistant.reasoning_delta', forward('assistant.reasoning_delta')),
			session.on('assistant.message_delta', forward('assistant.message_delta')),
			session.on('assistant.message', forward('assistant.message')),
			session.on('assistant.usage', forward('assistant.usage')),
			session.on('assistant.run_result', forward('assistant.run_result')),
			session.on('session.idle', forward('session.idle')),
			session.on('session.error', forward('session.error')),
			session.on('tool.execution_start', forward('tool.execution_start')),
			session.on('tool.execution_complete', forward('tool.execution_complete')),
			session.on('session.compaction_complete', forward('session.compaction_complete')),
			session.on('user.message_delivered', forward('user.message_delivered')),
			session.on('user.messages_dropped', forward('user.messages_dropped')),
			session.on('session.metadata', forward('session.metadata')),
		);
	}

	unsubscribeEvents(): void {
		for (const unsub of this.eventUnsubscribers) unsub();
		this.eventUnsubscribers = [];
		this.earlyEventBuffer = EMPTY_EVENT_BUFFER;
	}

	async disconnectSession(): Promise<void> {
		this.unsubscribeEvents();
		if (this.currentSession) {
			try {
				await this.currentSession.disconnect();
			} catch { /* ignore */ }
			this.currentSession = null;
		}
		this.configToolbar.updateContextIndicator();
	}

	async disconnectAllSessions(): Promise<void> {
		await this.disconnectSession();
		for (const [, bg] of this.activeSessions) {
			bg.detach();
			try { await bg.session.disconnect(); } catch { /* ignore */ }
		}
		this.activeSessions.clear();
	}

	newConversation(): void {
		// Invalidate any in-flight session selection or restore
		this.sidebar.cancelInFlightSelection();

		// Save the current session to background instead of disconnecting it
		if (this.currentSession && this.currentSessionId) {
			this.sidebar.saveCurrentToBackground();
		} else {
			// Without an id it cannot be kept in the background, so stop it.
			this.unsubscribeEvents();
			void this.currentSession?.disconnect().catch(() => {});
			this.currentSession = null;
		}
		this.currentSessionId = null;
		this.pendingSessionLabel = null;
		this.messages = [];
		this.sessionToolGrants = new Set();
		this.runCounters = newRunCounters();
		if (this.fullRenderTimer) {
			window.clearTimeout(this.fullRenderTimer);
			this.fullRenderTimer = null;
		}
		this.streamingContent = '';
		this.lastFullRenderLen = 0;
		this.streamingBodyEl = null;
		this.streamingWrapperEl = null;
		this.toolCallsContainer = null;
		this.activeToolCalls.clear();
		this.renderer.clearReasoningState();
		this.renderer.clearTaskPanelState();
		if (this.streamingComponent) {
			this.removeChild(this.streamingComponent);
			this.streamingComponent = null;
		}
		this.isStreaming = false;
		this.selectedAgent = this.plugin.settings.featureAgents?.chat ?? '';
		this.selectedModel = '';
		// A new conversation starts at the vault root with the active note as its context.
		this.workingDir = '';
		this.contextNotePath = this.activeNotePath;
		this.scopePaths = [];
		this.disabledSources = new Set();
		this.configToolbar.updateSourcesButton();
		this.configToolbar.updateCwdButton();
		this.updateConfigUI();
		this.configToolbar.updateContextIndicator();
		this.configDirty = true;
		this.attachments = [];
		this.chatContainer.empty();
		this.renderer.renderWelcome();
		this.inputArea.renderAttachments();
		this.inputArea.renderScopeBar();
		this.renderer.updateSendButton();
		this.sidebar.renderSessionList();
		// New conversation: currentSessionId/selectedAgent/selectedModel were all just reset
		// above, so both the kicker and the state line need to reflect it (#217).
		this.refreshComposerState();
	}

	// ── Session config building ──────────────────────────────────

	buildSessionConfig(opts: {
		model?: string;
		systemContent?: string;
		selectedAgentName?: string;
		/**
		 * Session id to resume, for rebuilding a session that already had a conversation
		 * (e.g. a `configDirty` rebuild in `ensureSession()`) — carried into the new
		 * `Session`'s config so `send()` passes `resume` even though the fresh `Session`
		 * itself starts with an empty `_sessionId` (see `ensureSession()`).
		 */
		resume?: string;
	}): SessionConfig {
		// The conversation this config is for. The handler below can run when another is in front.
		const grants = this.sessionToolGrants;

		// Permission handler — canUseTool for Agent SDK
		const permissionHandler: import('./agentService').PermissionHandler = async (toolName, input, options) => {
			// AskUserQuestion is a question UI, not an approval gate (issue #182) — intercept it
			// before the auto-allow short-circuit below (AC-6: an unanswered auto-allow reproduces
			// the bug this fixes) and before ToolApprovalModal. No suggestions/persistRules/
			// sessionToolGrants handling applies here.
			if (toolName === 'AskUserQuestion') {
				const modal = new AskUserQuestionModal(this.app, input as unknown as import('./modals/askUserQuestionModal').AskUserQuestionInputLike);
				modal.open();
				return modal.promise;
			}
			if (this.plugin.settings.toolApproval === 'allow') {
				// Auto-allow mode: every call is allowed anyway, so echoing the CLI's
				// suggestions back would only persist rules that buy nothing (issue #193).
				return {behavior: 'allow' as const, updatedInput: input};
			}
			const modal = new ToolApprovalModal(this.app, {
				toolName,
				input,
				title: options.title,
				displayName: options.displayName,
				description: options.description,
				suggestions: options.suggestions,
				toolUseID: options.toolUseID,
				defaultToNo: options.defaultToNo,
				suppressAlwaysAllowRule: options.suppressAlwaysAllowRule,
				signal: options.signal,
				otherConversation: grants === this.sessionToolGrants ? undefined : {name: this.conversationName(grants)},
			});
			modal.open();
			const {result, persistRules} = await modal.promise;
			if (options.signal.aborted) return {behavior: 'deny' as const, message: 'Request cancelled'};

			// Accumulate the approval in memory (issue #193 round 2) so it survives the Agent
			// SDK's per-send() process respawn — destination: 'session' (sessionScopePermissions())
			// only covers the current CLI process. Only addRules/'allow' suggestions translate;
			// see extractAllowRuleStrings()'s doc comment for what's skipped and why. Skipped
			// entirely when the CLI set suppressAlwaysAllowRule (issue #268) — that hint means the
			// rule this ask's suggestions would produce grants more than this single approved call,
			// so nothing beyond the one-off `result.behavior === 'allow'` above may widen it.
			if (result.behavior === 'allow' && !options.suppressAlwaysAllowRule && options.suggestions && options.suggestions.length > 0) {
				const newRules = extractAllowRuleStrings(options.suggestions);
				if (newRules.length > 0) {
					for (const rule of newRules) grants.add(rule);
					// Push the update to the live Session immediately so the *next* send() on
					// this same (un-rebuilt) session already carries it — buildSessionConfig()
					// only seeds a session at creation/rebuild time.
					this.grantSessions.get(grants)?.applyToolGrants(grants);
				}
			}

			// "Always allow" (issue #197) — persist into the plugin-folder settings.json, deliberately
			// separate from #193's in-memory accumulation above (which always runs for an allowed
			// call regardless of scope). The modal itself never writes; this is the one call site
			// that does, per the configWriter.ts file-writing rule in CLAUDE.md.
			if (persistRules.length > 0) {
				try {
					await persistToolApprovalRules(this.app, persistRules);
					new Notice(`Synapse: saved to this device's plugin settings — ${persistRules.join(', ')}`);
				} catch (e) {
					debugTrace('[synapse] Failed to persist tool-approval rule:', e);
					new Notice(e instanceof Error ? e.message : '[synapse] Failed to persist tool-approval rule.');
				}
			}

			return result;
		};

		// Elicitation handler — shows a form modal for structured input requests
		const elicitationHandler: import('./agentService').ElicitationHandler = (context) => {
			const modal = new ElicitationModal(this.app, context);
			modal.open();
			return modal.promise;
		};

		const reasoningEffort = this.plugin.settings.reasoningEffort;
		// Newer models default thinking display to 'omitted' — thinking blocks then arrive with
		// empty text and the reasoning box has nothing to show. Ask for summarized thinking
		// unless reasoning is off or the model is known not to support adaptive thinking.
		const modelInfo = this.models.find(m => m.id === (opts.model ?? ''));
		const showThinking = reasoningEffort !== 'none' && modelInfo?.supportsAdaptiveThinking !== false;

		// Build workspace path info for the system prompt — session-stable content only
		// (issue #201). Active note, working directory, the vault-structure block, and the
		// current agent all vary between turns of the same resumed conversation, so they're
		// delivered per-turn in the user message instead (see `handleSend()`'s
		// `buildTurnContextBlock()` call) rather than here, where a change would invalidate
		// the cached prefix and everything behind it.
		const vaultRoot = this.getVaultBasePath().replace(/\\/g, '/');
		const wsInfo = `[Workspace Path Information]\nVault root: ${vaultRoot}`;
		let systemContent = (opts.systemContent
			? opts.systemContent + '\n\n' + wsInfo
			: wsInfo) + buildResilienceHint();

		const effectiveAgentName = opts.selectedAgentName !== undefined ? opts.selectedAgentName : (this.plugin.settings.featureAgents?.chat || '');

		systemContent += buildSelfImproveHint();

		// Per-conversation source toggles (view/sourceFilter.ts): plugins/MCP servers/skill sources the
		// user switched off for this conversation. Everything is on when `disabledSources` is empty.
		const sourceFilter = buildSourceFilter({
			disabled: this.disabledSources,
			inventory: buildSourceInventory(this.sourceInventoryUsage()),
			enabledSkills: Array.from(this.enabledSkills),
			plugins: getSynapsePluginConfig(this.app),
		});
		const filterSettings = Object.keys(sourceFilter.enabledPlugins).length > 0
			? {enabledPlugins: sourceFilter.enabledPlugins}
			: undefined;
		const sessionSettings = buildInMemoryPermissionSettings(this.sessionToolGrants, filterSettings);

		const config: SessionConfig = {
			model: opts.model,
			// Interactive chat panel only (issue #103) — real token-level streaming instead
			// of one lump per turn. One-shot helpers (chat/inlineChat) and unattended paths
			// (search, Telegram) don't go through buildSessionConfig
			// and gain nothing from the extra stream_event volume.
			includePartialMessages: true,
			canUseTool: permissionHandler,
			onElicitation: elicitationHandler,
			cwd: this.getWorkingDirectory(),
			plugins: sourceFilter.plugins,
			skills: sourceFilter.skills,
			...(sourceFilter.disallowedTools.length > 0 ? {disallowedTools: sourceFilter.disallowedTools} : {}),
			agent: effectiveAgentName || undefined,
			// Explicitly enable the plan/task-tracking tools (issue #264) — CLI 2.1.268 made
			// them default only on a specific model list; on other models (Opus 5.x, Sonnet 5)
			// they're unavailable unless listed here. `allowedTools` only auto-allows/enables —
			// it doesn't replace or narrow the default toolset (`tools` would) — so this can't
			// widen a vault agent's `tools:` restriction (AC-2); that restriction is enforced by
			// the CLI itself from the agent's own definition file, a separate mechanism from this
			// top-level session's toolset. Copied (rather than assigned directly) so nothing here
			// can mutate the shared constant.
			allowedTools: [...PLAN_TRACKING_TOOLS],
			// Append to the Claude Code preset rather than replacing it — a plain
			// string here would wipe the default system prompt (tool usage, agentic
			// behavior) and the model stops using tools or reading files.
			systemPrompt: {type: 'preset', preset: 'claude_code', append: systemContent},
			...(reasoningEffort !== '' ? {effort: reasoningEffort as ReasoningEffort} : {}),
			...(showThinking ? {thinking: {type: 'adaptive', display: 'summarized'} as const} : {}),
			...(opts.resume ? {resume: opts.resume} : {}),
			// Seed a (re)built session with whatever grants this conversation already
			// accumulated (issue #193 round 2) — survives a configDirty rebuild the same way
			// `resume` above does. Omitted entirely when nothing has been granted yet.
			...(sessionSettings ? {settings: sessionSettings} : {}),
		};

		return config;
	}

	private conversationName(grants: Set<string>): string | undefined {
		const id = this.grantSessions.get(grants)?.resumeSessionId;
		return (id && stripSessionTypePrefix(this.sessionNames[id] ?? '')) || undefined;
	}

	// ── Utilities ────────────────────────────────────────────────

	getWorkingDirectory(): string {
		const base = this.getVaultBasePath();
		if (!this.workingDir) return base;
		return base + '/' + normalizePath(this.workingDir);
	}

	/** Format an error for display. */
	formatErrorForChat(rawError: string): string {
		return `Error: ${friendlyEndpointAuthError(stripErrorPrefix(rawError))}`;
	}

	getVaultBasePath(): string {
		return getVaultBasePath(this.app);
	}

	scrollToBottom(): void {
		// Only auto-scroll if user is near the bottom
		const threshold = 100;
		const isNear = this.chatContainer.scrollHeight - this.chatContainer.scrollTop - this.chatContainer.clientHeight < threshold;
		if (isNear) {
			window.requestAnimationFrame(() => {
				this.chatContainer.scrollTop = this.chatContainer.scrollHeight;
			});
		}
	}

	forceScrollToBottom(): void {
		// Double rAF ensures layout is complete after markdown rendering
		window.requestAnimationFrame(() => {
			window.requestAnimationFrame(() => {
				this.chatContainer.scrollTop = this.chatContainer.scrollHeight;
			});
		});
	}
}

// ── Feature modules ─────────────────────────────────────────────
// All view feature modules now compose as real controller instances on `SynapseView`
// (`search`, `configToolbar`, `renderer`, `inputArea`, `sidebar`) — the
// prototype-injection section that used to live here is gone with the last
// conversion (sessionSidebar → SessionSidebarController).
