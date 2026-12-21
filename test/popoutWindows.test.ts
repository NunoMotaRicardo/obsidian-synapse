import {describe, it, expect, vi} from 'vitest';
import {MarkdownView} from 'obsidian';
import {InputAreaController} from '../src/view/inputArea';
import {SessionSidebarController} from '../src/view/sessionSidebar';
import {ConfigToolbarController} from '../src/view/configToolbar';
import {FakeElement, FakeWindow} from './fakeDom';

/** Build a composer inside `win`; `leaves` are the workspace's Markdown views, oldest first. */
function composer(win: FakeWindow) {
	const containerEl = win.document.body.createDiv();
	const workspace = {
		getActiveViewOfType: () => null,
		getMostRecentLeaf: vi.fn((): {view: unknown} | null => null),
		iterateAllLeaves: vi.fn((_cb: (leaf: {view: unknown}) => void) => {}),
	};
	const cleanups: Array<() => void> = [];
	const view = {
		containerEl,
		app: {workspace},
		attachments: [],
		scopePaths: [],
		agents: [],
		models: [],
		enabledSkills: new Set<string>(),
		activeSelection: null as unknown,
		cursorPosition: null as unknown,
		configToolbar: {updateCwdButton: () => {}, openCwdPicker: () => {}},
		register: (cleanup: () => void) => cleanups.push(cleanup),
		handleSend: vi.fn(),
	} as Record<string, unknown> & {handleSend: ReturnType<typeof vi.fn>; inputEl?: unknown};
	const controller = new InputAreaController({app: view.app, view} as never);
	controller.build(containerEl as never);
	const input = view.inputEl as unknown as FakeElement;
	const poll = () => (controller as unknown as {pollSelection(): void}).pollSelection();
	return {controller, view, input, containerEl, workspace, poll, cleanups};
}

function markdownView(win: FakeWindow, path: string, selected: string) {
	const view = new (MarkdownView as unknown as new () => Record<string, unknown>)();
	view.containerEl = win.document.body.createDiv();
	view.file = {path, name: path};
	view.editor = {
		getCursor: (which: string) => ({line: 0, ch: which === 'from' ? 0 : selected.length}),
		getRange: () => selected,
	};
	return view;
}

describe('Enter to send', () => {
	const pressEnter = (win: FakeWindow) => win.emit('keydown', {key: 'Enter', shiftKey: false});

	it('listens on the window the composer is in', () => {
		const popout = new FakeWindow();
		const {input, view} = composer(popout);
		input.focus();
		pressEnter(popout);
		expect(view.handleSend).toHaveBeenCalledTimes(1);
	});

	it('follows the composer to another window and cleans up there', () => {
		const main = new FakeWindow();
		const popout = new FakeWindow();
		const {input, containerEl, view, cleanups} = composer(main);
		containerEl.moveTo(popout);
		input.focus();
		pressEnter(popout);
		expect(view.handleSend).toHaveBeenCalledTimes(1);
		expect(main.count('keydown')).toBe(0);
		cleanups.forEach(c => c());
		expect(popout.count('keydown')).toBe(0);
	});
});

describe('tracked selection while the chat has focus', () => {
	it('survives a click in a popout chat', () => {
		const popout = new FakeWindow();
		const env = composer(popout);
		const note = markdownView(popout, 'a.md', 'picked');
		env.workspace.getMostRecentLeaf.mockReturnValue({view: note});
		env.view.activeSelection = {filePath: 'a.md', fileName: 'a.md', text: 'picked', startLine: 1, startChar: 0, endLine: 1, endChar: 6};
		env.input.focus();
		env.poll();
		expect(env.view.activeSelection).toMatchObject({text: 'picked'});
	});

	it('comes from the most recently used note, not the first one open', () => {
		const win = new FakeWindow();
		const env = composer(win);
		const first = markdownView(win, 'first.md', 'old');
		const recent = markdownView(win, 'recent.md', 'new');
		env.workspace.iterateAllLeaves.mockImplementation(cb => [first, recent].forEach(view => cb({view})));
		env.workspace.getMostRecentLeaf.mockReturnValue({view: recent});
		env.input.focus();
		env.poll();
		expect(env.view.activeSelection).toMatchObject({filePath: 'recent.md', text: 'new'});
	});
});

describe('attach file', () => {
	it('adds the file input to the document of the attach button', () => {
		const popout = new FakeWindow();
		const {containerEl} = composer(popout);
		const input = {type: '', multiple: false, classList: {add: () => {}}, addEventListener: () => {}, click: () => {}};
		const appendChild = vi.spyOn(popout.document.body, 'appendChild').mockImplementation(el => el);
		vi.stubGlobal('createEl', () => input);
		containerEl.find('synapse-f-btn-attach').click();
		expect(appendChild).toHaveBeenCalledWith(input);
		vi.unstubAllGlobals();
	});
});

describe('sidebar splitter', () => {
	it('drags using the document the splitter is in', () => {
		const popout = new FakeWindow();
		const splitterEl = popout.document.body.createDiv();
		const controller = new SessionSidebarController({view: {splitterEl, register: () => {}}} as never);
		const sidebar = controller as unknown as {sidebarEl: FakeElement; sidebarWidth: number; renderSessionList(): void};
		sidebar.sidebarEl = popout.document.body.createDiv();
		sidebar.renderSessionList = () => {};
		sidebar.sidebarWidth = 100;
		controller.initSplitter();
		splitterEl.emit('mousedown', {clientX: 500});
		popout.document.emit('mousemove', {clientX: 450});
		expect(sidebar.sidebarWidth).toBe(150);
		popout.document.emit('mouseup');
		expect(popout.document.count('mousemove')).toBe(0);
		expect(popout.document.body.hasClass('synapse-no-select')).toBe(false);
	});
});

describe('sources popover', () => {
	it('opens and listens in the window of its button', () => {
		const popout = new FakeWindow();
		const view = {
			disabledSources: new Set<string>(),
			sourceInventoryUsage: () => undefined,
			refreshSourceProbe: () => new Promise<void>(() => {}),
		};
		const controller = new ConfigToolbarController({view} as never);
		const toolbar = controller as unknown as {sourcesBtnEl: FakeElement; openSourcesPopover(): void};
		toolbar.sourcesBtnEl = popout.document.body.createEl('button');
		toolbar.openSourcesPopover();
		expect(popout.document.body.findAll('synapse-sources-popover')).toHaveLength(1);
		popout.document.emit('keydown', {key: 'Escape'});
		expect(popout.document.body.findAll('synapse-sources-popover')).toHaveLength(0);
		expect(popout.document.count('mousedown')).toBe(0);
	});
});
