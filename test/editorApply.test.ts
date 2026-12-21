import {describe, it, expect, vi, beforeEach} from 'vitest';
import {registerEditorMenu, registerFileMenu, showEditOrInsertModal} from '../src/editor/editorMenu';
import {promptModal} from '../src/modals/promptModal';
import {TFile} from './setup';

const notices = vi.hoisted(() => [] as string[]);

// The shared mock has no `editorInfoField`, a silent `Notice` and no submenu support.
vi.mock('obsidian', async () => {
	const {TFile, TFolder} = await vi.importActual<typeof import('./setup')>('./setup');
	return {
		TFile,
		TFolder,
		editorInfoField: 'editorInfoField',
		MarkdownView: class {},
		Notice: class {
			constructor(message: string) { notices.push(message); }
			hide() {}
		},
		normalizePath: (p: string) => p,
	};
});
vi.mock('../src/main', () => ({default: class {}, SYNAPSE_ICON_ID: 'synapse'}));
vi.mock('../src/synapseView', () => ({SYNAPSE_VIEW_TYPE: 'synapse', SynapseView: class {}, registerInlineSession: vi.fn()}));
vi.mock('../src/vaultPaths', () => ({getVaultBasePath: () => '/vault', getSynapsePluginConfig: () => []}));
vi.mock('../src/modals/promptModal', () => ({promptModal: vi.fn()}));

const clipboard = {writeText: vi.fn().mockResolvedValue(undefined)};

interface Change {from: number; to?: number; insert: string}

/** Just enough of a CM6 `EditorView`: one document, the file it shows, a selection. */
function fakeEditor(text: string, path = 'a.md') {
	const editor = {
		text,
		file: new TFile(path),
		dom: {isConnected: true},
		selection: {head: 0, from: 0, to: 0, empty: true},
		dispatch: vi.fn(),
		get state() {
			const t = editor.text;
			return {
				selection: {main: editor.selection},
				field: () => ({file: editor.file}),
				sliceDoc: (from: number, to: number) => t.slice(from, to),
				doc: {
					length: t.length,
					toString: () => t,
					lineAt: (pos: number) => {
						const from = t.lastIndexOf('\n', pos - 1) + 1;
						const end = t.indexOf('\n', pos);
						const to = end === -1 ? t.length : end;
						return {from, to, text: t.slice(from, to)};
					},
				},
			};
		},
	};
	editor.dispatch.mockImplementation(({changes}: {changes: Change}) => {
		editor.text = editor.text.slice(0, changes.from) + changes.insert + editor.text.slice(changes.to ?? changes.from);
	});
	return editor;
}
type FakeEditor = ReturnType<typeof fakeEditor>;

/** Menu fake recording every item (submenus included) by title. */
function fakeMenu(clicks: Map<string, () => void>) {
	const menu = {
		addSeparator: () => menu,
		addItem: (build: (item: unknown) => void) => {
			let title = '';
			const item = {
				setTitle: (t: string) => { title = t; return item; },
				setIcon: () => item,
				onClick: (cb: () => void) => { clicks.set(title, cb); return item; },
				setSubmenu: () => fakeMenu(clicks),
			};
			build(item);
			return menu;
		},
	};
	return menu;
}

/** Register both context menus and return a way to open them plus a controllable model reply. */
function setup(editor: FakeEditor, image = new TFile('img/photo.png')) {
	let reply!: (content: string) => void;
	const inlineChat = vi.fn(() => new Promise(resolve => {
		reply = content => resolve({content, sessionId: 's'});
	}));
	const handlers: Record<string, (...args: unknown[]) => void> = {};
	const activeView = {editor: {cm: editor}};
	const plugin = {
		agentService: {inlineChat},
		settings: {},
		registerEvent: () => {},
		app: {
			metadataCache: {getFirstLinkpathDest: () => image},
			workspace: {
				on: (name: string, cb: (...args: unknown[]) => void) => { handlers[name] = cb; },
				getActiveFile: () => editor.file,
				getActiveViewOfType: () => activeView,
			},
		},
	} as never;
	registerEditorMenu(plugin);
	registerFileMenu(plugin);
	const open = (name: 'editor-menu' | 'file-menu') => {
		const clicks = new Map<string, () => void>();
		handlers[name]!(fakeMenu(clicks), name === 'editor-menu' ? {} : image, activeView);
		return clicks;
	};
	return {
		plugin, inlineChat, open,
		answer: async (content: string) => {
			await vi.waitFor(() => expect(inlineChat).toHaveBeenCalled());
			reply(content);
			await new Promise(resolve => setTimeout(resolve, 0));
		},
	};
}

beforeEach(() => {
	notices.length = 0;
	clipboard.writeText.mockClear();
	vi.mocked(promptModal).mockClear();
	vi.stubGlobal('navigator', {clipboard});
});

const EMBED = 'intro\n![[photo.png]]\noutro';

function expectCopied(editor: FakeEditor, result: string) {
	expect(editor.dispatch).not.toHaveBeenCalled();
	expect(clipboard.writeText).toHaveBeenCalledWith(result);
	expect(notices.some(n => n.includes('clipboard'))).toBe(true);
}

describe('image actions never write into the wrong place', () => {
	const actions = ['Extract text below', 'Convert to Mermaid below'];
	const reply = '```mermaid\ngraph TD\n```';

	function start(title: string) {
		const editor = fakeEditor(EMBED);
		editor.selection.head = EMBED.indexOf('![[');
		const env = setup(editor);
		env.open('editor-menu').get(title)!();
		return {editor, ...env};
	}

	it.each(actions)('%s applies when nothing changed', async title => {
		const {editor, answer} = start(title);
		await answer(reply);
		expect(editor.text).toBe(`intro\n![[photo.png]]\n\n${reply}\noutro`);
		expect(clipboard.writeText).not.toHaveBeenCalled();
	});

	it.each(actions)('%s copies instead when another file is open in the editor', async title => {
		const {editor, answer} = start(title);
		editor.file = new TFile('b.md');
		await answer(reply);
		expectCopied(editor, reply);
		expect(notices.some(n => n.endsWith('inserted.'))).toBe(false);
	});

	it.each(actions)('%s copies instead when the editor was closed', async title => {
		const {editor, answer} = start(title);
		editor.dom.isConnected = false;
		await answer(reply);
		expectCopied(editor, reply);
	});

	it.each(actions)('%s copies instead when the embed moved', async title => {
		const {editor, answer} = start(title);
		editor.text = 'a new first line\n' + editor.text;
		await answer(reply);
		expectCopied(editor, reply);
	});

	it('ask about image copies instead when another file is open', async () => {
		const {editor, answer} = start('Ask about image');
		vi.mocked(promptModal).mock.calls[0]![1].onSubmit('what is it?');
		editor.file = new TFile('b.md');
		await answer('a cat');
		expectCopied(editor, 'a cat');
	});

	it('replace copies instead when the embed was edited', async () => {
		const editor = fakeEditor(EMBED);
		const {open, answer} = setup(editor);
		open('file-menu').get('Replace with extracted content')!();
		editor.text = EMBED.replace('photo', 'other');
		await answer('text');
		expectCopied(editor, 'text');
	});

	it('does not replace a note transclusion that shares the image basename', () => {
		const editor = fakeEditor('![[photo]]\n![[photo|alias]]');
		const {open, inlineChat} = setup(editor);
		open('file-menu').get('Replace with extracted content')!();
		expect(inlineChat).not.toHaveBeenCalled();
		expect(notices.some(n => n.includes('could not find a reference'))).toBe(true);
	});
});

describe('edit/insert', () => {
	async function run(editor: FakeEditor, change: () => void, content: string) {
		const {plugin, answer} = setup(editor);
		showEditOrInsertModal(plugin, editor as never);
		vi.mocked(promptModal).mock.calls[0]![1].onSubmit('do it');
		change();
		await answer(content);
	}

	const selecting = () => {
		const editor = fakeEditor('one two three');
		editor.selection = {head: 7, from: 4, to: 7, empty: false};
		return editor;
	};

	it('edits the selection of the same file', async () => {
		const editor = selecting();
		await run(editor, () => {}, 'TWO');
		expect(editor.text).toBe('one TWO three');
	});

	it('copies instead when another file has the same text at those offsets', async () => {
		const editor = selecting();
		await run(editor, () => { editor.file = new TFile('copy.md'); }, 'TWO');
		expectCopied(editor, 'TWO');
	});

	it('inserts at the cursor only while the whole note is unchanged', async () => {
		const editor = fakeEditor('abc');
		await run(editor, () => { editor.text = 'abcd'; }, 'new');
		expectCopied(editor, 'new');
	});
});
