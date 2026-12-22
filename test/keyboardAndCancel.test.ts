import {describe, it, expect, vi, beforeEach} from 'vitest';
import {Menu, Modal} from 'obsidian';
import {SessionSidebarController} from '../src/view/sessionSidebar';
import {SearchPanelController} from '../src/view/searchPanel';
import {ConfigToolbarController} from '../src/view/configToolbar';
import {InputAreaController} from '../src/view/inputArea';
import {FolderTreeModal} from '../src/modals/folderTreeModal';
import {createMockApp, seedFolder} from './setup';
import {FakeElement, FakeWindow} from './fakeDom';

beforeEach(() => { vi.restoreAllMocks(); });

const newBody = (): FakeElement => new FakeWindow().document.body;
const expectButton = (el: FakeElement) => {
	expect(el.tagName).toBe('button');
	expect(el.attrs.type).toBe('button');
};

describe('session rows', () => {
	function row() {
		const controller = new SessionSidebarController({view: {sessionNames: {}, sessionList: []}} as never);
		const internals = controller as unknown as {
			confirmDeleteSession: ReturnType<typeof vi.fn>;
			deleteSessionById: ReturnType<typeof vi.fn>;
			showSessionContextMenu(e: unknown, id: string): void;
		};
		internals.confirmDeleteSession = vi.fn();
		internals.deleteSessionById = vi.fn();
		return internals;
	}

	it('asks for confirmation from the context menu', () => {
		const clicks = new Map<string, () => void>();
		vi.spyOn(Menu.prototype, 'addItem').mockImplementation(function (this: Menu, build: (item: never) => unknown) {
			let title = '';
			const item = {
				setTitle: (t: string) => { title = t; return item; },
				setIcon: () => item,
				onClick: (cb: () => void) => { clicks.set(title, cb); return item; },
			};
			build(item as never);
			return this;
		});
		(Menu.prototype as unknown as {showAtMouseEvent: () => void}).showAtMouseEvent = () => {};
		const sidebar = row();
		sidebar.showSessionContextMenu({preventDefault() {}, stopPropagation() {}}, 'abc');
		clicks.get('Delete')!();
		expect(sidebar.confirmDeleteSession).toHaveBeenCalledWith('abc');
		expect(sidebar.deleteSessionById).not.toHaveBeenCalled();
	});

	it('leaves keys pressed on its own buttons to those buttons', () => {
		const onClick = vi.fn();
		const list = newBody();
		const controller = new SessionSidebarController({view: {sessionNames: {}, activeSessions: new Map()}} as never);
		const internals = controller as unknown as {
			sidebarWidth: number;
			renderSessionItem(parent: unknown, session: unknown, opts: unknown): void;
		};
		internals.sidebarWidth = 200;
		internals.renderSessionItem(list, {sessionId: 'abc', summary: 'Name', lastModified: 0}, {
			onClick, onContextMenu: () => {},
		});
		const item = list.children[0]!;
		const button = item.createEl('button');
		const pressed = button.emit('keydown', {key: 'Enter'});
		expect(onClick).not.toHaveBeenCalled();
		expect(pressed.defaultPrevented).toBe(false);
		item.emit('keydown', {key: 'Enter'});
		expect(onClick).toHaveBeenCalledTimes(1);
	});
});

function searchPanel() {
	const finishers: Array<() => void> = [];
	let signal!: AbortSignal;
	const inlineChat = vi.fn((options: {abortController: AbortController}) => new Promise(resolve => {
		signal = options.abortController.signal;
		finishers.push(() => resolve({content: '[{"file":"late.md","reason":"r"}]'}));
	}));
	const app = createMockApp();
	const plugin = {settings: {searchMode: 'basic', featureAgents: {}}, agentService: {inlineChat}};
	const controller = new SearchPanelController({
		app, plugin, view: {agents: []}, getVaultBasePath: () => '/vault',
	} as never);
	const root = newBody();
	const internals = controller as unknown as Record<string, unknown>;
	internals.searchResultsEl = root.createDiv();
	internals.searchBtnEl = root.createEl('button');
	internals.searchInputEl = {value: 'query'};
	return {
		controller,
		results: internals.searchResultsEl as FakeElement,
		finish: async (run = 0) => { finishers[run]!(); await new Promise(resolve => setTimeout(resolve, 0)); },
		signal: () => signal,
	};
}

describe('search', () => {
	it('clears the loading indicator on cancel and ignores the late reply', async () => {
		const env = searchPanel();
		void env.controller.handleSearch();
		expect(env.results.findAll('synapse-search-loading')).toHaveLength(1);
		await env.controller.handleSearch();
		expect(env.results.children).toHaveLength(0);
		await env.finish();
		expect(env.results.children).toHaveLength(0);
	});

	it('aborts a running search on disconnect', async () => {
		const env = searchPanel();
		void env.controller.handleSearch();
		await env.controller.disconnect();
		expect(env.signal().aborted).toBe(true);
		expect(env.results.children).toHaveLength(0);
		expect(env.controller.isSearching).toBe(false);
	});

	it('lets a cancelled run finish without ending the next one', async () => {
		const env = searchPanel();
		void env.controller.handleSearch();
		await env.controller.handleSearch();
		void env.controller.handleSearch();
		await env.finish(0);
		expect(env.controller.isSearching).toBe(true);
		expect(env.results.findAll('synapse-search-loading')).toHaveLength(1);
	});

	it('renders result names as buttons', () => {
		const env = searchPanel();
		env.controller.renderSearchResults('[{"file":"a.md","reason":""}]');
		expectButton(env.results.find('synapse-search-result-name'));
	});
});

describe('keyboard-reachable controls', () => {
	it('toggles debug from a button', () => {
		const chatContainer = newBody();
		const view = {showDebugInfo: false};
		const toolbar = new ConfigToolbarController({view, chatContainer} as never);
		const internals = toolbar as unknown as Record<string, unknown> & {build(parent: FakeElement): void};
		for (const name of ['useMenuForSelect', 'updateReasoningBadge', 'updateToolsBadge', 'updateSourcesButton', 'updateContextIndicator']) {
			internals[name] = () => {};
		}
		const root = newBody();
		internals.build(root);
		const debug = root.find('synapse-debug-toggle');
		expectButton(debug);
		debug.click();
		expect(view.showDebugInfo).toBe(true);
		expect(debug.attrs['aria-pressed']).toBe('true');
		expect(chatContainer.hasClass('synapse-hide-debug')).toBe(false);
	});

	it('removes attachments, scope and selection with buttons', () => {
		const view = {
			attachments: [{type: 'file', name: 'a.md', path: 'a.md'}],
			scopePaths: ['x'],
			activeSelection: {filePath: 'a.md', fileName: 'a.md', startLine: 1, endLine: 1},
			app: {vault: {getName: () => 'v'}},
		};
		const composer = new InputAreaController({view, app: view.app} as never);
		const internals = composer as unknown as Record<string, unknown> & {renderActiveNoteBar(): void};
		const root = newBody();
		for (const bar of ['attachmentsBar', 'scopeBar', 'activeNoteBar']) internals[bar] = root.createDiv();
		composer.renderAttachments();
		composer.renderScopeBar();
		internals.renderActiveNoteBar();
		const removes = root.findAll('synapse-attachment-remove');
		expect(removes).toHaveLength(3);
		removes.forEach(expectButton);
	});

	it('expands and picks folders with buttons', () => {
		const app = createMockApp();
		seedFolder(app as never, 'top/inner');
		(app.vault as unknown as {getName: () => string}).getName = () => 'vault';
		const onSelect = vi.fn();
		const modal = new FolderTreeModal(app as never, '', onSelect);
		const contentEl = newBody();
		(modal as unknown as {contentEl: FakeElement}).contentEl = contentEl;
		vi.spyOn(Modal.prototype, 'close').mockImplementation(() => {});
		modal.onOpen();

		const toggle = () => contentEl.findAll('synapse-scope-toggle')[1]!;
		expectButton(toggle());
		expect(toggle().attrs['aria-expanded']).toBe('true');
		toggle().click();
		expect(toggle().attrs['aria-expanded']).toBe('false');
		expect(contentEl.doc.activeElement).toBe(toggle());
		expect(onSelect).not.toHaveBeenCalled();

		const pick = contentEl.findAll('synapse-scope-pick')[1]!;
		expectButton(pick);
		pick.click();
		expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({path: 'top'}));
	});
});

describe('masthead tabs', () => {
	it('are buttons', async () => {
		const {readFileSync} = await import('node:fs');
		const source = readFileSync(new URL('../src/synapseView.ts', import.meta.url), 'utf8');
		expect(source).toMatch(/tabBarEl\.createEl\('button', \{cls: 'synapse-masthead-tab/);
	});
});
