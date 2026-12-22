import {Editor, EventRef, MarkdownView, editorInfoField, Menu, Notice, TFile, TFolder, normalizePath} from 'obsidian';
import type {EditorView} from '@codemirror/view';
import SynapsePlugin, {SYNAPSE_ICON_ID} from '../main';
import type {PermissionHandler, SdkPluginConfig} from '../agentService';
import {getVaultBasePath, getSynapsePluginConfig} from '../vaultPaths';
import {getCmView} from '../utils';
import {promptModal} from '../modals/promptModal';

import {SYNAPSE_VIEW_TYPE, SynapseView, registerInlineSession} from '../synapseView';
import {friendlyEndpointAuthError, stripErrorPrefix} from '../toolErrors';
import type {SelectionInfo} from '../types';

/** Plain-language explanations for the API safety filter's reason codes. */
const FILTER_REASONS: Record<string, string> = {
	reasoning_extraction: 'the content looks like an AI model’s internal reasoning (for example a copied “Thinking…” panel)',
};

/**
 * Explain an API safety-filter block (the raw error is a wall of text). Names the model and
 * the filter's reason code when present, says why a harmless request can still be blocked,
 * and lists what to try. Returns null when the error is not a filter block.
 */
function describeFilterBlock(message: string): string | null {
	if (!/safeguards flagged|safety classifier/i.test(message)) return null;
	const model = /API Error: (.+?)’?'?s safeguards/.exec(message)?.[1];
	const code = /Details: `?\[([a-z_]+)\]/i.exec(message)?.[1];
	const reason = code ? (FILTER_REASONS[code] ?? code.replace(/_/g, ' ')) : undefined;
	return `Claude Synapse: ${model ? `${model}’s` : 'the model’s'} safety filter blocked this request` +
		(reason ? ` because ${reason}.` : '.') +
		'\n\nThe filter checks everything Synapse sends, and Edit/Insert sends the whole note, ' +
		'so a harmless instruction can still be blocked by content elsewhere in the note. Nothing was changed.' +
		'\n\nTry: remove or shorten that content, select a smaller passage, or choose another agent for ' +
		'“Inline editor operations” in Settings → Claude Synapse.';
}

/** Show an error Notice; filter blocks get a longer, explanatory message. */
function showErrorNotice(error: unknown): void {
	const message = String(error);
	const filterBlock = describeFilterBlock(message);
	if (filterBlock) {
		console.warn('Synapse: request blocked by the API safety filter', message);
		new Notice(filterBlock, 20000);
		return;
	}
	new Notice(`Claude Synapse: error — ${friendlyEndpointAuthError(stripErrorPrefix(message))}`);
}

/**
 * Register the editor right-click item: a single flat "Edit with Synapse" (text
 * selected) or "Insert with Synapse" (no selection) entry. When the cursor line
 * holds an image embed, a "Claude Synapse" submenu with the image actions is added too.
 */
export function registerEditorMenu(plugin: SynapsePlugin): void {
	plugin.registerEvent(
		(plugin.app.workspace as unknown as {on: (name: string, cb: (menu: Menu, editor: Editor, view: MarkdownView) => void) => EventRef}).on('editor-menu', (menu: Menu, editor: Editor, view: MarkdownView) => {
			const cmView = getCmView(view);
			if (!cmView) return;

			const hasSelection = !cmView.state.selection.main.empty;
			menu.addItem((item) =>
				item.setTitle(hasSelection ? 'Edit with Synapse' : 'Insert with Synapse')
					.setIcon(SYNAPSE_ICON_ID)
					.onClick(() => showEditOrInsertModal(plugin, cmView)),
			);

			const imageResult = resolveImageEmbedOnLine(plugin, cmView);
			if (imageResult) {
				menu.addItem((item) => {
					item.setTitle('Claude Synapse')
						.setIcon(SYNAPSE_ICON_ID);
					const submenu: Menu = (item as unknown as {setSubmenu: () => Menu}).setSubmenu();
					buildEditorImageMenu(submenu, plugin, imageResult.file, imageResult.target);
				});
			}
		}),
	);
}

/**
 * Register the vault file-explorer context menu: a flat chat item for markdown notes,
 * a Synapse submenu for folders and for image files.
 */
export function registerFileMenu(plugin: SynapsePlugin): void {
	plugin.registerEvent(
		(plugin.app.workspace as unknown as {on: (name: string, cb: (menu: Menu, abstractFile: TFile | TFolder) => void) => EventRef}).on('file-menu', (menu: Menu, abstractFile: TFile | TFolder) => {
			if (abstractFile instanceof TFolder) {
				buildFolderMenu(menu, plugin, abstractFile);
				return;
			}
			if (!(abstractFile instanceof TFile)) return;

			// Image files
			if (IMAGE_EXTENSIONS.has(abstractFile.extension.toLowerCase())) {
				buildImageMenu(menu, plugin, abstractFile);
				return;
			}

			// Markdown files only
			if (abstractFile.extension !== 'md') return;

			menu.addItem((item) =>
				item.setTitle('Chat with Claude Synapse')
					.setIcon(SYNAPSE_ICON_ID)
					.onClick(async () => {
						const leaf = plugin.app.workspace.getLeaf();
						await leaf.openFile(abstractFile);
						openSynapseView(plugin);
					}),
			);
		}),
	);
}

/* ── Folder context menu ──────────────────────────────────────── */

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg']);

/** Add Synapse submenu items for a folder in the vault tree. */
function buildFolderMenu(menu: Menu, plugin: SynapsePlugin, folder: TFolder): void {
	menu.addItem((item) => {
		item.setTitle('Claude Synapse')
			.setIcon(SYNAPSE_ICON_ID);

		const submenu: Menu = (item as unknown as {setSubmenu: () => Menu}).setSubmenu();

		submenu.addItem((si) =>
			si.setTitle('New note')
				.setIcon('file-plus')
				.onClick(() => showNewNoteModal(plugin, folder)),
		);
		submenu.addItem((si) =>
			si.setTitle('New canvas')
				.setIcon('layout-dashboard')
				.onClick(() => showNewCanvasModal(plugin, folder)),
		);
		submenu.addItem((si) =>
			si.setTitle('New summary note')
				.setIcon('file-text')
				.onClick(() => void createSummaryNote(plugin, folder)),
		);

		submenu.addSeparator();

		submenu.addItem((si) =>
			si.setTitle('Semantic search')
				.setIcon('search')
				.onClick(() => void openSynapseSearchWithScope(plugin, folder.path)),
		);
		submenu.addItem((si) =>
			si.setTitle('Chat with Claude Synapse')
				.setIcon(SYNAPSE_ICON_ID)
				.onClick(() => void openSynapseViewWithScope(plugin, folder.path)),
		);
	});
}

/* ── Folder actions ─────────────────────────────────────────── */

/**
 * Generate a unique filename in the folder, based on a stem and extension
 * (issue #238 — consolidated from the former identical `uniqueFileName` and
 * `uniqueNoteName` pair; callers pass `'md'` or `'canvas'`).
 */
function uniqueName(folder: TFolder, stem: string, extension: string): string {
	const existing = new Set(
		folder.children
			.filter((c): c is TFile => c instanceof TFile && c.extension === extension)
			.map((f) => f.basename),
	);
	if (!existing.has(stem)) return stem;
	for (let i = 2; ; i++) {
		const candidate = `${stem} ${i}`;
		if (!existing.has(candidate)) return candidate;
	}
}

/** Show a modal asking for an optional template type, then create a new note. */
function showNewNoteModal(plugin: SynapsePlugin, folder: TFolder): void {
	promptModal(plugin.app, {
		title: 'New note',
		description: 'Optionally specify a template type for the note:',
		placeholder: 'Ex: daily notes, meeting notes, project brief',
		goLabel: 'Create',
		onSubmit: (templateType) => void createNewNote(plugin, folder, templateType),
	});
}

async function createNewNote(plugin: SynapsePlugin, folder: TFolder, templateType: string): Promise<void> {
	if (!plugin.agentService) { new Notice('Synapse is not configured.'); return; }

	const templateClause = templateType
		? `The note should follow a "${templateType}" template. `
		: '';

	const notice = new Notice('Synapse: creating note…', 0);
	try {
		// Ask the LLM for a suggested filename and structured content
		const {content: result, sessionId} = await plugin.agentService.inlineChat({
			app: plugin.app,
			prompt:
				`Create a new Markdown note. ${templateClause}` +
				`Return the output in exactly this format:\n` +
				`TITLE: <short descriptive title for the note>\n` +
				`---\n` +
				`<note content in Markdown>`,
			agent: plugin.settings.featureAgents?.inline || undefined,
			plugins: getVaultPlugins(plugin),
			systemMessage:
				'You are a note creation assistant. When asked to create a note, return a title line ' +
				'followed by the separator --- and then the note body in Markdown. ' +
				'Do not include markdown code fences or extra explanations.',
			profile: 'textTransform',
		});
		registerInlineSession(plugin, sessionId, `New note in ${folder.name}`);

		if (!result) { notice.hide(); new Notice('Synapse: no response.'); return; }

		// Parse title and content
		let title = 'New note';
		let content = result.trim();
		const sepIndex = content.indexOf('---');
		if (sepIndex !== -1) {
			const header = content.slice(0, sepIndex).trim();
			const titleMatch = header.match(/^TITLE:\s*(.+)/i);
			if (titleMatch && titleMatch[1]) {
				title = titleMatch[1].trim();
			}
			content = content.slice(sepIndex + 3).trim();
		}

		// Sanitise title for filename
		title = title.replace(/[\\/:*?"<>|]/g, '').trim() || 'New note';
		const basename = uniqueName(folder, title, 'md');
		const filePath = normalizePath(`${folder.path}/${basename}.md`);

		const newFile = await plugin.app.vault.create(filePath, content);
		notice.hide();
		new Notice(`Claude Synapse: created "${basename}".`);

		// Open the new note
		const leaf = plugin.app.workspace.getLeaf();
		await leaf.openFile(newFile);
	} catch (e) {
		notice.hide();
		showErrorNotice(e);
	}
}

/** Show a modal asking for an optional template type, then create a new canvas. */
function showNewCanvasModal(plugin: SynapsePlugin, folder: TFolder): void {
	promptModal(plugin.app, {
		title: 'New canvas',
		description: 'Optionally specify a template type for the canvas:',
		placeholder: 'Ex: brainstorming, project plan, mind map',
		goLabel: 'Create',
		onSubmit: (templateType) => void createNewCanvas(plugin, folder, templateType),
	});
}

async function createNewCanvas(plugin: SynapsePlugin, folder: TFolder, templateType: string): Promise<void> {
	if (!plugin.agentService) { new Notice('Synapse is not configured.'); return; }

	const templateClause = templateType
		? `The canvas should follow a "${templateType}" template. `
		: '';

	const notice = new Notice('Synapse: creating canvas\u2026', 0);
	try {
		const {content: result, sessionId} = await plugin.agentService.inlineChat({
			app: plugin.app,
			prompt:
				`Create an Obsidian canvas. ${templateClause}` +
				`Return the output in exactly this format:\n` +
				`TITLE: <short descriptive title for the canvas>\n` +
				`---\n` +
				`<valid Obsidian canvas JSON>`,
			agent: plugin.settings.featureAgents?.inline || undefined,
			plugins: getVaultPlugins(plugin),
			systemMessage:
				'You are a canvas creation assistant for Obsidian. When asked to create a canvas, return a title line ' +
				'followed by the separator --- and then valid Obsidian .canvas JSON.\n\n' +
				'Obsidian canvas format is a JSON object with "nodes" and "edges" arrays.\n' +
				'Each node has: id (unique string), type ("text", "group", "file", or "link"), ' +
				'x, y (number), width, height (number). Text nodes also have a "text" field (Markdown string). ' +
				'Group nodes have a "label" field. Link nodes have a "url" field.\n' +
				'Each edge has: id (unique string), fromNode, toNode (node id strings), ' +
				'fromSide, toSide ("top"|"bottom"|"left"|"right"), and optionally "label" (string).\n' +
				'Layout nodes with enough spacing (at least 50px gaps). Use reasonable sizes (width 250-400, height 100-250).\n' +
				'Do not include markdown code fences or extra explanations. Return ONLY the title and JSON.',
			profile: 'textTransform',
		});
		registerInlineSession(plugin, sessionId, `New canvas in ${folder.name}`);

		if (!result) { notice.hide(); new Notice('Synapse: no response.'); return; }

		// Parse title and content
		let title = 'New canvas';
		let content = result.trim();
		const sepIndex = content.indexOf('---');
		if (sepIndex !== -1) {
			const header = content.slice(0, sepIndex).trim();
			const titleMatch = header.match(/^TITLE:\s*(.+)/i);
			if (titleMatch && titleMatch[1]) {
				title = titleMatch[1].trim();
			}
			content = content.slice(sepIndex + 3).trim();
		}

		// Validate that content is valid JSON with nodes array
		try {
			const parsed: unknown = JSON.parse(content);
			if (
				typeof parsed !== 'object' || parsed === null ||
				!('nodes' in parsed) || !Array.isArray((parsed as {nodes?: unknown}).nodes)
			) {
				throw new Error('Missing nodes array');
			}
			content = JSON.stringify(parsed, null, '\t');
		} catch (e) {
			notice.hide();
			new Notice(`Claude Synapse: invalid canvas format \u2014 ${String(e)}`);
			return;
		}

		// Sanitise title for filename
		title = title.replace(/[\\/:*?"<>|]/g, '').trim() || 'New canvas';
		const basename = uniqueName(folder, title, 'canvas');
		const filePath = normalizePath(`${folder.path}/${basename}.canvas`);

		const newFile = await plugin.app.vault.create(filePath, content);
		notice.hide();
		new Notice(`Claude Synapse: created "${basename}".`);

		// Open the new canvas
		const leaf = plugin.app.workspace.getLeaf();
		await leaf.openFile(newFile);
	} catch (e) {
		notice.hide();
		showErrorNotice(e);
	}
}

async function createSummaryNote(plugin: SynapsePlugin, folder: TFolder): Promise<void> {
	if (!plugin.agentService) { new Notice('Synapse is not configured.'); return; }

	// Gather markdown notes in the folder
	const mdFiles = folder.children
		.filter((c): c is TFile => c instanceof TFile && c.extension === 'md')
		.sort((a, b) => a.basename.localeCompare(b.basename));

	if (mdFiles.length === 0) {
		new Notice('Synapse: no notes found in this folder.');
		return;
	}

	const notice = new Notice('Synapse: creating summary…', 0);
	try {
		// Read all notes (truncate each to keep within context limits)
		const MAX_PER_NOTE = 2000;
		const noteContents: string[] = [];
		for (const f of mdFiles) {
			let text = await plugin.app.vault.cachedRead(f);
			if (text.length > MAX_PER_NOTE) text = text.slice(0, MAX_PER_NOTE) + '\n…(truncated)';
			noteContents.push(`## ${f.basename}\n${text}`);
		}

		const combined = noteContents.join('\n\n---\n\n');

		const {content: result, sessionId} = await plugin.agentService.inlineChat({
			app: plugin.app,
			prompt:
				`Summarize the following ${mdFiles.length} notes from the folder "${folder.name}". ` +
				`Produce a single cohesive summary note in Markdown that captures the key topics, ` +
				`themes, and important details across all notes.\n\n${combined}`,
			agent: plugin.settings.featureAgents?.inline || undefined,
			plugins: getVaultPlugins(plugin),
			systemMessage:
				'You are a note summarisation assistant. Return ONLY the summary note in Markdown. ' +
				'Do not include markdown code fences, introductory text, or explanations.',
			profile: 'textTransform',
		});
		registerInlineSession(plugin, sessionId, `Summary of ${folder.name}`);

		if (!result) { notice.hide(); new Notice('Synapse: no response.'); return; }

		const basename = uniqueName(folder, `${folder.name} — Summary`, 'md');
		const filePath = normalizePath(`${folder.path}/${basename}.md`);

		const newFile = await plugin.app.vault.create(filePath, result.trim());
		notice.hide();
		new Notice(`Claude Synapse: created "${basename}".`);

		const leaf = plugin.app.workspace.getLeaf();
		await leaf.openFile(newFile);
	} catch (e) {
		notice.hide();
		showErrorNotice(e);
	}
}

/* ── Image context menu ───────────────────────────────────────── */

const IMAGE_EXT_PATTERN = Array.from(IMAGE_EXTENSIONS).join('|');

/** Regex for wikilink image embed: ![[filename.ext]] or ![[filename.ext|alt]] */
const WIKILINK_IMAGE_RE = new RegExp(`!\\[\\[([^\\]|]+\\.(?:${IMAGE_EXT_PATTERN}))(?:\\|[^\\]]*)?\\]\\]`, 'i');
/** Regex for standard markdown image embed: ![alt](path.ext) */
const MARKDOWN_IMAGE_RE = new RegExp(`!\\[[^\\]]*\\]\\(([^)]+\\.(?:${IMAGE_EXT_PATTERN}))\\)`, 'i');

/* ── Applying late results ────────────────────────────────────── */

/**
 * A range of a note as it was when a request started. The editor view outlives the note
 * (opening another file reuses it), so the offsets alone do not identify the target.
 */
interface NoteRange {
	view: EditorView;
	file: TFile | null;
	from: number;
	to: number;
	original: string;
	/** Set when the whole note must be unchanged: an insert point has no text of its own to compare. */
	doc?: string;
}

function fileInView(view: EditorView): TFile | null {
	return view.state.field(editorInfoField, false)?.file ?? null;
}

function captureRange(view: EditorView, from: number, to: number): NoteRange {
	return {view, file: fileInView(view), from, to, original: view.state.sliceDoc(from, to)};
}

/**
 * Dispatch `change` only while the captured range is still the same text of the same,
 * still open note; otherwise put `result` on the clipboard so it is not lost.
 * Returns whether the note was changed.
 */
async function applyOrCopy(
	target: NoteRange,
	result: string,
	change: () => {from: number; to?: number; insert: string},
): Promise<boolean> {
	const {view, file, from, to, original, doc} = target;
	const intact = view.dom.isConnected
		&& fileInView(view) === file
		&& (doc !== undefined
			? view.state.doc.toString() === doc
			: view.state.doc.length >= to && view.state.sliceDoc(from, to) === original);
	if (intact) {
		view.dispatch({changes: change()});
		return true;
	}
	try {
		await navigator.clipboard.writeText(result);
		new Notice('Synapse: the note changed in the meantime, so the result was copied to your clipboard instead.');
	} catch {
		new Notice('Synapse: the note changed in the meantime and the result could not be applied or copied.');
	}
	return false;
}

/**
 * Check whether the cursor line contains an image embed and resolve the
 * referenced file. Returns the resolved TFile or null.
 */
function resolveImageEmbedOnLine(
	plugin: SynapsePlugin,
	view: EditorView,
): {file: TFile; target: NoteRange} | null {
	const sel = view.state.selection.main;
	const line = view.state.doc.lineAt(sel.head);
	const lineText = line.text;

	let linkpath: string | null = null;
	let matchFrom = 0;
	let matchLength = 0;
	const wikiMatch = WIKILINK_IMAGE_RE.exec(lineText);
	if (wikiMatch && wikiMatch[1]) {
		linkpath = wikiMatch[1];
		matchFrom = wikiMatch.index;
		matchLength = wikiMatch[0].length;
	} else {
		const mdMatch = MARKDOWN_IMAGE_RE.exec(lineText);
		if (mdMatch && mdMatch[1]) {
			linkpath = mdMatch[1];
			matchFrom = mdMatch.index;
			matchLength = mdMatch[0].length;
		}
	}
	if (!linkpath) return null;

	const activeFile = plugin.app.workspace.getActiveFile();
	const resolved = plugin.app.metadataCache.getFirstLinkpathDest(linkpath, activeFile?.path ?? '');
	if (!resolved || !IMAGE_EXTENSIONS.has(resolved.extension.toLowerCase())) return null;
	return {
		file: resolved,
		target: captureRange(view, line.from + matchFrom, line.from + matchFrom + matchLength),
	};
}

/**
 * Populate a menu with image-specific Synapse actions for editor context menu.
 * Shown when the cursor is on a line containing an image embed.
 */
function buildEditorImageMenu(menu: Menu, plugin: SynapsePlugin, file: TFile, embed: NoteRange): void {
	menu.addItem((item) =>
		item.setTitle('Extract text below')
			.setIcon('arrow-down-to-line')
			.onClick(() => void extractAndInsertBelow(plugin, file, embed)),
	);
	menu.addItem((item) =>
		item.setTitle('Convert to Mermaid below')
			.setIcon('git-fork')
			.onClick(() => void convertToMermaidBelow(plugin, file, embed)),
	);
	menu.addItem((item) =>
		item.setTitle('Ask about image')
			.setIcon('message-circle')
			.onClick(() => showAskAboutImageModal(plugin, file, embed)),
	);
}

/** "Ask about image" — user enters a free-form prompt about the image. */
function showAskAboutImageModal(plugin: SynapsePlugin, file: TFile, embedHint?: NoteRange): void {
	promptModal(plugin.app, {
		title: 'Ask about image',
		description: `Ask a question about ${file.name}:`,
		placeholder: 'Ex: what does this diagram show?',
		goLabel: 'Ask',
		requiredNotice: 'Please enter a question.',
		onSubmit: (prompt) => void askAboutImage(plugin, file, prompt, embedHint),
	});
}

/** Send a user prompt about an image and insert the response below the embed. */
async function askAboutImage(plugin: SynapsePlugin, file: TFile, userPrompt: string, embedHint?: NoteRange): Promise<void> {
	if (!plugin.agentService) { new Notice('Synapse is not configured.'); return; }

	const target = getEmbedTarget(plugin, file, embedHint);
	if (!target) return;

	const absPath = getAbsolutePath(plugin, file);
	const notice = new Notice('Synapse: asking about image…', 0);
	try {
		const {content: result, sessionId} = await plugin.agentService.inlineChat({
			app: plugin.app,
			prompt: `${userPrompt}\n\n---\nAttached image: ${file.name}\nPath: ${absPath}`,
			agent: plugin.settings.featureAgents?.vision || undefined,
			plugins: getVaultPlugins(plugin),
			systemMessage:
				'You are an image analysis assistant. Read the image at the provided path with your Read tool, ' +
				'then answer the user’s question about it. ' +
				'Return your answer as clean Markdown. Do not include markdown code fences or introductory text.',
			profile: 'readOnly',
		});
		registerInlineSession(plugin, sessionId, `Ask: ${userPrompt.slice(0, 30)}`);

		const raw = result?.trim() ?? null;
		if (!raw) { notice.hide(); new Notice('Synapse: no response.'); return; }

		const applied = await insertBelowEmbed(target, raw);
		notice.hide();
		if (applied) new Notice('Synapse: response inserted.');
	} catch (e) {
		notice.hide();
		showErrorNotice(e);
	}
}

/** Add Synapse submenu items for an image file in the vault tree. */
function buildImageMenu(menu: Menu, plugin: SynapsePlugin, file: TFile): void {
	menu.addItem((item) => {
		item.setTitle('Claude Synapse')
			.setIcon(SYNAPSE_ICON_ID);

		const submenu: Menu = (item as unknown as {setSubmenu: () => Menu}).setSubmenu();

		submenu.addItem((si) =>
			si.setTitle('Insert extracted content below')
				.setIcon('arrow-down-to-line')
				.onClick(() => void extractAndInsertBelow(plugin, file)),
		);
		submenu.addItem((si) =>
			si.setTitle('Replace with extracted content')
				.setIcon('replace')
				.onClick(() => void extractAndReplace(plugin, file)),
		);
		submenu.addItem((si) =>
			si.setTitle('Convert to Mermaid diagram below')
				.setIcon('git-fork')
				.onClick(() => void convertToMermaidBelow(plugin, file)),
		);
		submenu.addItem((si) =>
			si.setTitle('Ask about image')
				.setIcon('message-circle')
				.onClick(() => showAskAboutImageModal(plugin, file)),
		);
	});
}

/** Get the absolute OS path for a vault file. */
function getAbsolutePath(plugin: SynapsePlugin, file: TFile): string {
	const basePath = getVaultBasePath(plugin.app);
	return basePath + '/' + file.path;
}

/** Get the SDK plugin configs to pass to inlineChat so the SDK can discover vault artifacts. */
function getVaultPlugins(plugin: SynapsePlugin): SdkPluginConfig[] {
	return getSynapsePluginConfig(plugin.app);
}

/** Extract content from an image by sending it to the LLM. */
async function extractImageContent(plugin: SynapsePlugin, file: TFile): Promise<string | null> {
	if (!plugin.agentService) { new Notice('Synapse is not configured.'); return null; }

	const absPath = getAbsolutePath(plugin, file);

	const {content: result, sessionId} = await plugin.agentService.inlineChat({
		app: plugin.app,
		prompt:
			`Extract all visible content from this image and convert it to well-structured Markdown. ` +
			`Include text, tables, lists, diagrams descriptions, and any other meaningful content. ` +
			`If the image contains a diagram or chart, describe it in detail.\n\n---\n` +
			`Attached image: ${file.name}\nPath: ${absPath}`,
		agent: plugin.settings.featureAgents?.vision || undefined,
		plugins: getVaultPlugins(plugin),
		systemMessage:
			'You are an image content extraction assistant. Read the image at the provided path with your Read tool, ' +
			'then extract all visible content from it ' +
			'and return it as clean Markdown. Do not include markdown code fences, introductory text, or explanations. ' +
			'Return only the extracted content.',
		profile: 'readOnly',
	});
	registerInlineSession(plugin, sessionId, `Extract ${file.name}`);

	return result?.trim() ?? null;
}

/**
 * Find the image embed reference in the active note's EditorView.
 * Searches for `![[filename]]` and `![...](path)` patterns.
 * Returns {from, to} of the full embed match, or null.
 */
function findImageEmbed(view: EditorView, file: TFile): {from: number; to: number} | null {
	const doc = view.state.doc.toString();

	// Try wikilink: ![[filename]] or ![[path/filename]]. Never the bare basename:
	// `![[name]]` transcludes the note of that name, not the image.
	const wikiPatterns = [
		`![[${file.path}]]`,
		`![[${file.name}]]`,
	];
	for (const pattern of wikiPatterns) {
		const idx = doc.indexOf(pattern);
		if (idx !== -1) return {from: idx, to: idx + pattern.length};
	}

	// Try wikilink with alt text: ![[filename|alt]]
	const wikiAltRegex = new RegExp(
		`!\\[\\[(?:${escapeRegex(file.path)}|${escapeRegex(file.name)})\\|[^\\]]*\\]\\]`
	);
	const wikiAltMatch = wikiAltRegex.exec(doc);
	if (wikiAltMatch) return {from: wikiAltMatch.index, to: wikiAltMatch.index + wikiAltMatch[0].length};

	// Try standard markdown: ![alt](path)
	const mdRegex = new RegExp(
		`!\\[[^\\]]*\\]\\((?:${escapeRegex(file.path)}|${escapeRegex(file.name)})\\)`
	);
	const mdMatch = mdRegex.exec(doc);
	if (mdMatch) return {from: mdMatch.index, to: mdMatch.index + mdMatch[0].length};

	return null;
}

/** Escape special regex characters in a string. */
function escapeRegex(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The embed of `file` to act on: the one the context menu was opened on, else the first
 * one in the active note. Returns `null` and shows a Notice when there is none.
 */
function getEmbedTarget(plugin: SynapsePlugin, file: TFile, embedHint?: NoteRange): NoteRange | null {
	if (embedHint) return embedHint;
	const activeView = plugin.app.workspace.getActiveViewOfType(MarkdownView);
	if (!activeView) {
		new Notice('Synapse: open a note that contains this image first.');
		return null;
	}
	const cmView = getCmView(activeView);
	if (!cmView) return null;

	const embed = findImageEmbed(cmView, file);
	if (!embed) {
		new Notice(`Claude Synapse: could not find a reference to "${file.name}" in the active note.`);
		return null;
	}
	return captureRange(cmView, embed.from, embed.to);
}

/** Insert `text` on a new paragraph after the line that contains the embed. */
function insertBelowEmbed(target: NoteRange, text: string): Promise<boolean> {
	return applyOrCopy(target, text, () => ({from: target.view.state.doc.lineAt(target.to).to, insert: '\n\n' + text}));
}

/** Extract image content and insert it below the embed in the active note. */
async function extractAndInsertBelow(plugin: SynapsePlugin, file: TFile, embedHint?: NoteRange): Promise<void> {
	const target = getEmbedTarget(plugin, file, embedHint);
	if (!target) return;

	const notice = new Notice('Synapse: extracting image content…', 0);
	try {
		const content = await extractImageContent(plugin, file);
		if (!content) { notice.hide(); new Notice('Synapse: no content extracted.'); return; }

		const applied = await insertBelowEmbed(target, content);
		notice.hide();
		if (applied) new Notice('Synapse: extracted content inserted.');
	} catch (e) {
		notice.hide();
		showErrorNotice(e);
	}
}

/** Extract image content and replace the embed in the active note. */
async function extractAndReplace(plugin: SynapsePlugin, file: TFile): Promise<void> {
	const target = getEmbedTarget(plugin, file);
	if (!target) return;

	const notice = new Notice('Synapse: extracting image content…', 0);
	try {
		const content = await extractImageContent(plugin, file);
		if (!content) { notice.hide(); new Notice('Synapse: no content extracted.'); return; }

		const applied = await applyOrCopy(target, content, () => ({from: target.from, to: target.to, insert: content}));
		notice.hide();
		if (applied) new Notice('Synapse: image replaced with extracted content.');
	} catch (e) {
		notice.hide();
		showErrorNotice(e);
	}
}

/** Convert an image to a Mermaid diagram and insert it below the embed in the active note. */
async function convertToMermaidBelow(plugin: SynapsePlugin, file: TFile, embedHint?: NoteRange): Promise<void> {
	const target = getEmbedTarget(plugin, file, embedHint);
	if (!target) return;

	if (!plugin.agentService) { new Notice('Synapse is not configured.'); return; }

	const absPath = getAbsolutePath(plugin, file);
	const notice = new Notice('Synapse: converting image to Mermaid diagram…', 0);
	try {
		const {content: result, sessionId} = await plugin.agentService.inlineChat({
			app: plugin.app,
			prompt:
				`Analyze this image and convert it into a Mermaid diagram. ` +
				`Use the mermaid skill available in the vault to produce valid Mermaid syntax. ` +
				`Choose the most appropriate diagram type (e.g. flowchart, sequenceDiagram, classDiagram, erDiagram, gantt, mindmap, etc.) ` +
				`that best represents the content of the image. ` +
				`Return only the Mermaid code block, with no additional explanation.\n\n---\n` +
				`Attached image: ${file.name}\nPath: ${absPath}`,
			agent: plugin.settings.featureAgents?.vision || undefined,
			plugins: getVaultPlugins(plugin),
			systemMessage:
				'You are an expert at converting visual diagrams and charts into Mermaid diagram syntax. Use <br> to break lines instead of \\n for obsidian compatibility. ' +
				'Read the image at the provided path with your Read tool first. ' +
				'Use the mermaid skill from the vault when available to validate and improve the diagram output. ' +
				'Analyze the provided image and return a single Mermaid code block (wrapped in ```mermaid ... ```) ' +
				'that faithfully represents the structure shown. Do not include any introductory text or explanation.',
			profile: 'attended',
		});
		registerInlineSession(plugin, sessionId, `Mermaid ${file.name}`);

		const raw = result?.trim() ?? null;
		if (!raw) { notice.hide(); new Notice('Synapse: no diagram generated.'); return; }

		// Extract the first ```mermaid fenced block, or wrap bare Mermaid content in a fence
		const fenceMatch = /```mermaid\b[\s\S]*?```/i.exec(raw);
		let mermaid: string;
		if (fenceMatch) {
			mermaid = fenceMatch[0];
		} else {
			// No fence found — check if it looks like raw Mermaid syntax and wrap it
			const looksLikeMermaid = /^\s*(graph|flowchart|sequenceDiagram|classDiagram|stateDiagram|erDiagram|gantt|pie|mindmap|timeline|gitGraph|block-beta|xychart-beta)\b/im.test(raw);
			if (!looksLikeMermaid) {
				notice.hide();
				new Notice('Synapse: could not find a valid Mermaid diagram in the response.');
				return;
			}
			mermaid = '```mermaid\n' + raw + '\n```';
		}

		const applied = await insertBelowEmbed(target, mermaid);
		notice.hide();
		if (applied) new Notice('Synapse: Mermaid diagram inserted.');
	} catch (e) {
		notice.hide();
		showErrorNotice(e);
	}
}

/* ── Edit / insert with Synapse ───────────────────────────────── */

const SELECTION_START = '<<<SELECTION_START>>>';
const SELECTION_END = '<<<SELECTION_END>>>';
const CURSOR_MARKER = '<<<CURSOR>>>';

const EDIT_INSERT_SYSTEM_MESSAGE =
	'You are an inline writing assistant embedded in a note editor. Return ONLY the requested text. ' +
	'Do not include explanations, introductory text, markdown code fences, surrounding quotes, ' +
	'or any of the <<<...>>> markers. If the instruction names a skill (for example a writing style), ' +
	'load it with the Skill tool first and follow it.';

/** Permission gate for edit/insert: only skill loading and file reading, never prompt. */
const allowSkillAndRead: PermissionHandler = (toolName, input) => Promise.resolve(
	toolName === 'Skill' || toolName === 'Read'
		? {behavior: 'allow', updatedInput: input}
		: {behavior: 'deny', message: 'Only the Skill and Read tools are available here.'},
);

/** Remove any marker strings the model may have echoed back. */
function stripMarkers(text: string): string {
	return text.split(SELECTION_START).join('')
		.split(SELECTION_END).join('')
		.split(CURSOR_MARKER).join('');
}

/**
 * Open the "Edit with Synapse" (text selected) or "Insert with Synapse" (no selection)
 * instruction modal. The model sees the whole note; the result is applied directly to
 * the note (Ctrl+Z undoes it).
 */
export function showEditOrInsertModal(plugin: SynapsePlugin, view: EditorView): void {
	const sel = view.state.selection.main;
	const mode: 'edit' | 'insert' = sel.empty ? 'insert' : 'edit';
	const doc = view.state.doc.toString();
	const range = captureRange(view, sel.from, sel.to);
	const target = mode === 'insert' ? {...range, doc} : range;

	promptModal(plugin.app, {
		title: mode === 'edit' ? 'Edit with Synapse' : 'Insert with Synapse',
		description: (mode === 'edit'
			? 'Describe how the selected text should be changed.'
			: 'Describe what should be inserted at the cursor.') +
			' You can name a skill to use, for example your writing style.',
		placeholder: mode === 'edit'
			? 'Ex: make it more concise, using my writing-style skill'
			: 'Ex: add a summary table of the points above',
		goLabel: mode === 'edit' ? 'Edit' : 'Insert',
		requiredNotice: 'Please enter instructions.',
		multiline: true,
		onSubmit: (instructions) => void runEditOrInsert(plugin, {mode, doc, target}, instructions),
	});
}

interface EditOrInsertContext {
	mode: 'edit' | 'insert';
	/** Full note text captured when the modal opened. */
	doc: string;
	target: NoteRange;
}

async function runEditOrInsert(
	plugin: SynapsePlugin,
	ctx: EditOrInsertContext,
	instructions: string,
): Promise<void> {
	if (!plugin.agentService) { new Notice('Synapse is not configured.'); return; }
	const {mode, doc, target} = ctx;
	const {from, to, original} = target;

	const marked = mode === 'edit'
		? doc.slice(0, from) + SELECTION_START + original + SELECTION_END + doc.slice(to)
		: doc.slice(0, from) + CURSOR_MARKER + doc.slice(from);
	const prompt = mode === 'edit'
		? `Edit the passage between ${SELECTION_START} and ${SELECTION_END} in the note below, following the instruction. ` +
			`Use the rest of the note as context only. Return ONLY the replacement text for the selected passage.\n\n` +
			`INSTRUCTION:\n${instructions}\n\nNOTE:\n${marked}`
		: `Write new text to insert at the position marked ${CURSOR_MARKER} in the note below, following the instruction. ` +
			`Use the rest of the note as context. Return ONLY the text to insert.\n\n` +
			`INSTRUCTION:\n${instructions}\n\nNOTE:\n${marked}`;

	const notice = new Notice(mode === 'edit' ? 'Synapse: editing…' : 'Synapse: inserting…', 0);
	try {
		// With skills the model may talk before its answer (e.g. "Loading the skill…");
		// inlineChat() concatenates every turn's text, so prefer the final result message.
		let finalResult: string | undefined;
		const {content: result, sessionId} = await plugin.agentService.inlineChat({
			app: plugin.app,
			prompt,
			agent: plugin.settings.featureAgents?.inline || undefined,
			plugins: getVaultPlugins(plugin),
			systemMessage: EDIT_INSERT_SYSTEM_MESSAGE,
			profile: 'skillAware',
			canUseTool: allowSkillAndRead,
			onEvent: (msg) => {
				if (msg.type === 'result' && 'result' in msg && typeof msg.result === 'string' && msg.result) {
					finalResult = msg.result;
				}
			},
		});
		registerInlineSession(plugin, sessionId, `${mode === 'edit' ? 'Edit' : 'Insert'}: ${instructions.slice(0, 30)}`);

		const text = finalResult ?? result;
		const cleaned = text ? stripMarkers(text).trim() : '';
		if (!cleaned) { notice.hide(); new Notice('Synapse: no response.'); return; }

		const lead = /^\s*/.exec(original)?.[0] ?? '';
		const trail = original.trim() ? (/\s*$/.exec(original)?.[0] ?? '') : '';
		await applyOrCopy(target, cleaned, () => mode === 'edit'
			? {from, to, insert: lead + cleaned + trail}
			: {from, insert: cleaned});
		notice.hide();
	} catch (e) {
		notice.hide();
		console.error('Synapse: edit/insert error', e);
		showErrorNotice(e);
	}
}
export {type SelectionInfo} from '../types';

/** "Chat with Claude Synapse" — open the sidebar view, optionally with prompt text and selection. */
export function openSynapseView(plugin: SynapsePlugin, promptText?: string, selection?: SelectionInfo): void {
	void (async () => {
		await plugin.activateView();
		if (promptText || selection) {
			const leaves = plugin.app.workspace.getLeavesOfType(SYNAPSE_VIEW_TYPE);
			if (leaves.length > 0 && leaves[0]) {
				const view = leaves[0].view as SynapseView;
				if (promptText) view.setPromptText(promptText);
				if (selection) view.addSelectionAttachment(promptText ?? '', selection);
			}
		}
	})();
}

/** Open the Synapse chat view with a specific folder set as scope. */
async function openSynapseViewWithScope(plugin: SynapsePlugin, folderPath: string): Promise<void> {
	await plugin.activateView();
	const leaves = plugin.app.workspace.getLeavesOfType(SYNAPSE_VIEW_TYPE);
	if (leaves.length > 0 && leaves[0]) {
		const view = leaves[0].view as SynapseView;
		view.setScope([folderPath]);
		view.setWorkingDir(folderPath);
	}
}

/** Open the Synapse search tab scoped to a specific folder. */
async function openSynapseSearchWithScope(plugin: SynapsePlugin, folderPath: string): Promise<void> {
	await plugin.activateView();
	const leaves = plugin.app.workspace.getLeavesOfType(SYNAPSE_VIEW_TYPE);
	if (leaves.length > 0 && leaves[0]) {
		const view = leaves[0].view as SynapseView;
		view.openSearchWithScope(folderPath);
	}
}
